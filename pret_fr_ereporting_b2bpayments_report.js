/**
 * @NApiVersion 2.1
 * @NScriptType ScheduledScript
 *
 * Version history (date = commit date):
 *   v1.0.0  (2026-07-14) - Initial release: B2B payments report from
 *                          customsearch_pret_france_payments_b2b.
 *   v1.0.1  (2026-08-17) - SubTotals grouped per invoice; Sender Id and timestamp corrected.
 *   v1.0.2  (2026-09-24) - Stray NUL byte removed from the grouping key.
 *   v1.0.3  (2026-09-25) - Test-only 'today' override parameter removed.
 *   v1.1.0  (2026-11-18) - 'Today is' override re-added for testing (custscript_pret_today_is_b2b,
 *                          Date). When blank the real date is used, so production is unaffected;
 *                          leave it blank on live deployments.
 *   v1.1.1  (2026-12-18) - Output file renamed to {YYMMDD}_AR_B2B_Payments_RPT_{HHMM}.xml.
 *   v1.2.0  (2026-12-18) - Search is now invoice-based: the reporting window is applied to the
 *                          PaymentDate column in the script (no trandate filter, which would be
 *                          the invoice date). ReportPeriod spans the accounting periods of the
 *                          invoices reported (earliest StartDate - latest EndDate).
 *
 * Builds a B2B Payments Report XML from saved search 'customsearch_pret_france_payments_b2b',
 * saves it to the File Cabinet and sends it via HTTPS API.
 *
 * Intended deployment schedule: runs on the 1st, 11th and 21st of every month. Since NetSuite's
 * scheduled-script recurrence UI cannot express "1st/11th/21st" directly, deploy this with a
 * Daily recurrence and let the script itself skip any day that isn't 1, 11 or 21 (see resolveWindow).
 *
 * Reporting window (based on "today"), applied to the invoice's PAYMENT date:
 *   today = 11  → invoices paid between the 1st  and the 10th of the current month (inclusive)
 *   today = 21  → invoices paid between the 11th and the 20th of the current month (inclusive)
 *   today = 1   → invoices paid between the 21st of the previous month and the last day of the
 *                 previous month (inclusive; today excluded)
 *   any other day → script exits without generating a report
 *
 * The saved search is invoice-based and returns invoices paid within the last two months. The
 * script keeps only the rows whose PaymentDate falls inside the window (filtered in code, so the
 * search's payment-date field does not need to be known here). No trandate filter is added: on an
 * invoice search trandate is the invoice date, not the payment date.
 *
 * Saved search columns expected (matched by custom label, not internal field ID):
 *   StartDate     — Invoice Accounting Period : Start Date    → ReportPeriod/StartDate (earliest)
 *   EndDate       — Invoice Accounting Period : End Date      → ReportPeriod/EndDate   (latest)
 *   InvoiceID     — Invoice Document Number                   → PaymentsReport/Invoice/InvoiceID
 *   IssueDate     — Invoice Date                              → PaymentsReport/Invoice/IssueDate
 *   PaymentDate   — Payment Date                              → PaymentsReport/Invoice/Payment/Date
 *   TaxRate       — Tax Item : Rate                           → SubTotals/TaxPercent
 *   CurrencyCode  — Currency                                  → SubTotals/CurrencyCode
 *   Amount        — Amount (summed)                           → SubTotals/Amount
 *   (Other columns, e.g. DueDate, Customer, Billing Country, are ignored.)
 *
 * Rows are grouped per (InvoiceID, PaymentDate) into one <Invoice>/<Payment>, with one <SubTotals>
 * per tax rate. ReportPeriod runs from the earliest StartDate to the latest EndDate among the
 * invoices reported, i.e. it covers the accounting periods of those invoices.
 *
 * Sender and Issuer blocks use fixed values: Sender is the Basware PDP, Issuer is Pret (France) SAS.
 *
 * Script Parameters (defined on the Script record in NetSuite):
 *   custscript_pret_api_url_b2b              Free-form text            — API endpoint URL
 *   custscript_pret_oauth_token_url_b2b      Free-form text            — OAuth2 token endpoint URL (client_credentials grant)
 *   custscript_pret_oauth_client_id_b2b      Free-form text            — OAuth2 client_id
 *   custscript_pret_oauth_client_secret_b2b  Free-form Text (Password) — OAuth2 client_secret
 *   custscript_pret_oauth_scope_b2b          Free-form text            — OAuth2 scope
 *   custscript_pret_api_doc_type_b2b         Free-form text            — Value sent as the X-Pret-Document-Type header
 *   custscript_pret_ubl_folder_b2b           Integer                   — File Cabinet folder ID for XML files
 *   custscript_pret_today_is_b2b             Date                      — 'Today is' (testing only): when set, the
 *                                                                        script runs as if today were this date (e.g.
 *                                                                        the 1st, 11th or 21st). Leave blank in production.
 */
define(['N/search', 'N/file', 'N/https', 'N/runtime', 'N/format', 'N/log'],
(search, file, https, runtime, format, log) => {

    const SEARCH_ID = 'customsearch_pret_france_payments_b2b';

    // ── execute ──────────────────────────────────────────────────────────────
    function execute(context) {
        try {
            const script      = runtime.getCurrentScript();
            const apiUrl       = script.getParameter({ name: 'custscript_pret_api_url_b2b' });
            const tokenUrl     = script.getParameter({ name: 'custscript_pret_oauth_token_url_b2b' });
            const clientId     = script.getParameter({ name: 'custscript_pret_oauth_client_id_b2b' });
            const clientSecret = script.getParameter({ name: 'custscript_pret_oauth_client_secret_b2b' });
            const scope        = script.getParameter({ name: 'custscript_pret_oauth_scope_b2b' });
            const apiDocType   = script.getParameter({ name: 'custscript_pret_api_doc_type_b2b' });
            const folderId    = parseInt(script.getParameter({ name: 'custscript_pret_ubl_folder_b2b' }), 10);

            if (!folderId || isNaN(folderId)) throw new Error('custscript_pret_ubl_folder_b2b parameter is not set on the deployment');

            const oauthConfigured = !!(tokenUrl && clientId && clientSecret && scope);
            log.audit('B2B PAYMENTS REPORT START', `Deployment: ${script.deploymentId} | url set: ${!!apiUrl} | oauth configured: ${oauthConfigured} | docType: ${apiDocType || '(empty)'} | folderId: ${folderId}`);

            const todayOverride = script.getParameter({ name: 'custscript_pret_today_is_b2b' });
            const today = resolveToday(todayOverride);
            log.debug('B2B PAYMENTS REPORT TODAY RESOLVED', `Today: ${fmtYYYYMMDD(today)} (day of month: ${today.getDate()}) | simulated: ${!!todayOverride}`);

            const window = resolveWindow(today);
            if (!window) {
                log.audit('B2B PAYMENTS REPORT SKIPPED', `Today (${fmtYYYYMMDD(today)}) is not the 1st, 11th or 21st — nothing to run`);
                return;
            }
            log.audit('B2B PAYMENTS REPORT WINDOW', `Today: ${fmtYYYYMMDD(today)} | Window: ${fmtYYYYMMDD(window.start)} - ${fmtYYYYMMDD(window.end)}`);

            log.audit('B2B PAYMENTS REPORT SEARCH START', `Search: ${SEARCH_ID}`);
            const allRows = runSearch();
            // YYYYMMDD strings compare correctly as text.
            const windowStart = fmtYYYYMMDD(window.start);
            const windowEnd   = fmtYYYYMMDD(window.end);
            const payments = allRows.filter(p => p.date >= windowStart && p.date <= windowEnd);
            const noDate = allRows.filter(p => !p.date).length;
            log.audit('B2B PAYMENTS REPORT SEARCH RESULTS', `Rows returned: ${allRows.length} | Paid within ${windowStart} - ${windowEnd}: ${payments.length} | Rows without PaymentDate: ${noDate}`);
            if (payments.length === 0) {
                log.audit('B2B PAYMENTS REPORT SKIPPED', `No invoices paid within ${windowStart} - ${windowEnd}`);
                return;
            }
            payments.forEach((p, i) => log.debug('B2B PAYMENTS REPORT ROW', `#${i + 1} | Invoice: ${p.invoiceId} | IssueDate: ${p.issueDate} | Date: ${p.date} | TaxPercent: ${p.taxPercent} | Currency: ${p.currencyCode} | Amount: ${p.amount}`));

            const rptId = `RPT-${today.getFullYear()}-${pad2(today.getDate())}${pad2(today.getMonth() + 1)}`;
            log.audit('B2B PAYMENTS REPORT ID', `RPT ID: ${rptId}`);

            const invoices = groupPaymentsByInvoice(payments);
            log.debug('B2B PAYMENTS REPORT GROUPED', `Rows: ${payments.length} | Invoice elements: ${invoices.length}`);

            const nowStamp = nowTimestamp();
            const xml = buildReportXml(rptId, invoices, nowStamp);
            log.debug('B2B PAYMENTS REPORT XML BUILT', `Length: ${xml.length} chars`);

            const fileName = `${nowStamp.slice(2, 8)}_AR_B2B_Payments_RPT_${nowStamp.slice(-4)}.xml`;
            log.audit('B2B PAYMENTS REPORT FILE SAVING', `File: ${fileName} | Folder: ${folderId}`);
            const xmlFile = file.create({
                name:     fileName,
                fileType: file.Type.XMLDOC,
                contents: xml,
                folder:   folderId
            });
            const fileId = xmlFile.save();
            log.audit('B2B PAYMENTS REPORT FILE SAVED', `File: ${fileName} | File ID: ${fileId}`);

            if (apiUrl && oauthConfigured && apiDocType) {
                try {
                    const bearerToken = getBearerToken(tokenUrl, clientId, clientSecret, scope);
                    log.audit('B2B PAYMENTS REPORT API CALLING', `POST ${apiUrl}`);
                    const response = https.post({
                        url:  apiUrl,
                        body: xml,
                        headers: {
                            'Content-Type':           'application/xml',
                            'Authorization':          `Bearer ${bearerToken}`,
                            'X-Pret-Document-Type':   apiDocType
                        }
                    });
                    if (response.code >= 200 && response.code < 300) {
                        log.audit('B2B PAYMENTS REPORT API SENT', `Status: ${response.code}`);
                    } else {
                        log.error('B2B PAYMENTS REPORT API FAILED', `Status: ${response.code} | Body: ${response.body}`);
                    }
                } catch (apiErr) {
                    log.error('B2B PAYMENTS REPORT API FAILED', `Name: ${apiErr.name} | Message: ${apiErr.message} | Stack: ${apiErr.stack}`);
                }
            } else {
                log.error('B2B PAYMENTS REPORT API SKIPPED', `Missing parameters — url: ${!!apiUrl} | oauth configured: ${oauthConfigured} | docType: ${!!apiDocType}`);
            }

            log.audit('B2B PAYMENTS REPORT COMPLETE', `RPT ID: ${rptId} | File ID: ${fileId} | Invoices: ${invoices.length}`);

        } catch (e) {
            log.error('B2B PAYMENTS REPORT FAILED', `${e.message}\n${e.stack}`);
        }
    }

    // ── date / window helpers ────────────────────────────────────────────────
    // 'Today is' override (testing only) — Date params normally come back as a Date, but accept
    // a date string too. Returns local midnight of that day; falls back to the real date if blank.
    function resolveToday(override) {
        if (!override) return new Date();
        const d = override instanceof Date ? override : format.parse({ value: override, type: format.Type.DATE });
        return new Date(d.getFullYear(), d.getMonth(), d.getDate());
    }

    // today=11 -> 1st-10th | today=21 -> 11th-20th | today=1 -> prev month 21st..end (excl. today) | else null
    function resolveWindow(today) {
        const y = today.getFullYear();
        const m = today.getMonth();
        const d = today.getDate();
        if (d === 11) return { start: new Date(y, m, 1),      end: new Date(y, m, 10) };
        if (d === 21) return { start: new Date(y, m, 11),     end: new Date(y, m, 20) };
        if (d === 1)  return { start: new Date(y, m - 1, 21), end: new Date(y, m, 0) };
        return null;
    }

    function pad2(n) {
        return String(n).padStart(2, '0');
    }

    function fmtYYYYMMDD(d) {
        return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
    }

    // Saved-search date columns come back as text in the user's NetSuite date format —
    // parse with N/format (locale-aware) then re-render as YYYYMMDD.
    function searchDateToYYYYMMDD(str) {
        if (!str) return '';
        try {
            return fmtYYYYMMDD(format.parse({ value: str, type: format.Type.DATE }));
        } catch (e) {
            return String(str).replace(/\D/g, '');
        }
    }

    function cleanNumber(v) {
        return parseFloat(String(v || '0').replace(/[^0-9.-]/g, '')) || 0;
    }

    // ── saved search ─────────────────────────────────────────────────────────
    function runSearch() {
        const loadedSearch = search.load({ id: SEARCH_ID });

        const labelMap = {};
        loadedSearch.columns.forEach(col => { if (col.label) labelMap[col.label] = col; });
        log.debug('B2B PAYMENTS REPORT SEARCH COLUMNS', `Labels found: ${Object.keys(labelMap).join(', ')}`);

        const required = ['StartDate', 'EndDate', 'InvoiceID', 'IssueDate', 'PaymentDate', 'TaxRate', 'CurrencyCode', 'Amount'];
        for (const label of required) {
            if (!labelMap[label]) throw new Error(`Saved search ${SEARCH_ID} is missing a column labeled "${label}"`);
        }

        const payments = [];
        const pagedData = loadedSearch.runPaged({ pageSize: 1000 });
        log.debug('B2B PAYMENTS REPORT SEARCH PAGED', `Total pages: ${pagedData.pageRanges.length} | Total count reported: ${pagedData.count}`);
        for (let p = 0; p < pagedData.pageRanges.length; p++) {
            const page = pagedData.fetch({ index: p });
            log.debug('B2B PAYMENTS REPORT PAGE FETCHED', `Page: ${p + 1}/${pagedData.pageRanges.length} | Rows: ${page.data.length}`);
            page.data.forEach(row => {
                payments.push({
                    reportStartDate: searchDateToYYYYMMDD(row.getValue(labelMap.StartDate)),
                    reportEndDate:   searchDateToYYYYMMDD(row.getValue(labelMap.EndDate)),
                    invoiceId:       row.getText(labelMap.InvoiceID) || row.getValue(labelMap.InvoiceID),
                    issueDate:       searchDateToYYYYMMDD(row.getValue(labelMap.IssueDate)),
                    date:            searchDateToYYYYMMDD(row.getValue(labelMap.PaymentDate)),
                    taxPercent:      cleanNumber(row.getValue(labelMap.TaxRate)),
                    currencyCode:    row.getText(labelMap.CurrencyCode) || row.getValue(labelMap.CurrencyCode),
                    amount:          cleanNumber(row.getValue(labelMap.Amount)).toFixed(2)
                });
            });
        }
        return payments;
    }

    // ── OAuth2 helper ────────────────────────────────────────────────────────
    // Fetches a fresh bearer token via the client_credentials grant. Called immediately
    // before each API send so the caller never has to worry about token expiry/refresh.
    function getBearerToken(tokenUrl, clientId, clientSecret, scope) {
        const body = `grant_type=client_credentials&client_id=${encodeURIComponent(clientId)}` +
                     `&client_secret=${encodeURIComponent(clientSecret)}&scope=${encodeURIComponent(scope)}`;
        const response = https.post({
            url:     tokenUrl,
            body:    body,
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        });
        if (response.code < 200 || response.code >= 300) {
            throw new Error(`Token request failed — Status: ${response.code} | Body: ${response.body}`);
        }
        const parsed = JSON.parse(response.body);
        if (!parsed.access_token) throw new Error(`Token response missing access_token — Body: ${response.body}`);
        return parsed.access_token;
    }

    // ── XML helpers ──────────────────────────────────────────────────────────
    function esc(v) {
        return String(v ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&apos;');
    }

    // NetSuite's server runtime clock is not guaranteed to be in the account's (or Basware's)
    // timezone, so new Date().getHours()/getDate() etc. can be off by an hour or land on the
    // wrong calendar day. Resolve wall-clock time explicitly in Europe/London instead — this
    // self-corrects for the GMT/BST switch automatically.
    function nowTimestamp() {
        const fmt = new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Europe/London',
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
        });
        const parts = {};
        fmt.formatToParts(new Date()).forEach(p => { parts[p.type] = p.value; });
        return `${parts.year}${parts.month}${parts.day}${parts.hour}${parts.minute}`;
    }

    // Groups flat search rows into one entry per (InvoiceID, PaymentDate), each carrying an array
    // of SubTotals — an invoice/payment can split across multiple tax rates (see B2B-Payments.xml
    // template, where INV-2025-2001 has both a 20% and a 10% SubTotals under the same Payment).
    function groupPaymentsByInvoice(payments) {
        const map = new Map();
        const order = [];
        payments.forEach(p => {
            const key = `${p.invoiceId} ${p.date}`;
            if (!map.has(key)) {
                map.set(key, {
                    reportStartDate: p.reportStartDate,
                    reportEndDate:   p.reportEndDate,
                    invoiceId:       p.invoiceId,
                    issueDate:       p.issueDate,
                    date:            p.date,
                    subtotals:       []
                });
                order.push(key);
            }
            map.get(key).subtotals.push({
                taxPercent:   p.taxPercent,
                currencyCode: p.currencyCode,
                amount:       p.amount
            });
        });
        return order.map(key => map.get(key));
    }

    // ── Report XML builder ───────────────────────────────────────────────────
    function buildReportXml(rptId, invoices, nowStamp) {
        // ReportPeriod covers the accounting periods of the invoices reported:
        // earliest period start to latest period end (YYYYMMDD strings sort as text).
        const starts = invoices.map(i => i.reportStartDate).filter(Boolean).sort();
        const ends   = invoices.map(i => i.reportEndDate).filter(Boolean).sort();
        const periodStart = starts[0] || '';
        const periodEnd   = ends[ends.length - 1] || '';

        let invoicesXml = '';
        invoices.forEach(inv => {
            let subtotalsXml = '';
            inv.subtotals.forEach(st => {
                subtotalsXml += `
                <SubTotals>
                    <TaxPercent>${st.taxPercent}</TaxPercent>
                    <CurrencyCode>${esc(st.currencyCode)}</CurrencyCode>
                    <Amount>${st.amount}</Amount>
                </SubTotals>`;
            });
            invoicesXml += `
        <Invoice>
            <InvoiceID>${esc(inv.invoiceId)}</InvoiceID>
            <IssueDate>${inv.issueDate}</IssueDate>
            <Payment>
                <Date>${inv.date}</Date>${subtotalsXml}
            </Payment>
        </Invoice>`;
        });

        return `<?xml version="1.0" encoding="UTF-8"?>
<Report>
    <ReportDocument>
        <Id>${esc(rptId)}</Id>
        <Name>Quarterly Invoice Payments Report</Name>
        <IssueDateTime>
            <DateTimeString>${nowStamp}</DateTimeString>
        </IssueDateTime>
        <TypeCode>IN</TypeCode>
        <References/>
        <Sender>
            <Id schemeId="0238">1771</Id>
            <Name>Basware Oyj</Name>
            <RoleCode>WK</RoleCode>
            <URIUniversalCommunication>
                <URIID>france.pdp@basware.com</URIID>
            </URIUniversalCommunication>
        </Sender>
        <Issuer>
            <Id schemeId="0002">533214003</Id>
            <Name>Pret (France) SAS</Name>
            <RoleCode>SE</RoleCode>
            <URIUniversalCommunication>
                <URIID>pretfranceaccounts@pret.com</URIID>
            </URIUniversalCommunication>
        </Issuer>
    </ReportDocument>

    <PaymentsReport>
        <ReportPeriod>
            <StartDate>${periodStart}</StartDate>
            <EndDate>${periodEnd}</EndDate>
        </ReportPeriod>${invoicesXml}
    </PaymentsReport>
</Report>`;
    }

    return { execute };
});

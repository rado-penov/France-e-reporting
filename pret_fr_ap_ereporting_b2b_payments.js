/**
 * @NApiVersion 2.1
 * @NScriptType ScheduledScript
 *
 * Version history (date = commit date):
 *   v1.0.0  (2026-09-24) - Initial release: B2B bills payments report from
 *                          customsearch_pret_france_bills_b2b; Issuer RoleCode BY; _vbb
 *                          parameters; JWT-claim diagnostics.
 *   v1.0.1  (2026-09-25) - Test-only 'today' override parameter and raw-token debug log removed.
 *   v1.1.0  (2026-11-18) - 'Today is' override re-added for testing (custscript_pret_today_is_vbb,
 *                          Date). When blank the real date is used, so production is unaffected;
 *                          leave it blank on live deployments.
 *   v1.1.1  (2026-12-04) - File renamed from pret_fr_ereporting_b2bbills_report.js to
 *                          pret_fr_ereporting_b2b_payments.js, alongside the new B2B bills
 *                          transactions report (pret_fr_ereporting_b2b_bills.js). No code change.
 *
 * Builds a B2B Bills (Vendor Bill) Payments Report XML from saved search 'customsearch_pret_france_bills_b2b',
 * saves it to the File Cabinet and sends it via HTTPS API.
 *
 * Intended deployment schedule: runs on the 1st, 11th and 21st of every month. Since NetSuite's
 * scheduled-script recurrence UI cannot express "1st/11th/21st" directly, deploy this with a
 * Daily recurrence and let the script itself skip any day that isn't 1, 11 or 21 (see resolveWindow).
 *
 * Reporting window (based on "today"):
 *   today = 11  → trandate between the 1st  and the 10th of the current month (inclusive)
 *   today = 21  → trandate between the 11th and the 20th of the current month (inclusive)
 *   today = 1   → trandate between the 21st of the previous month and today, EXCLUDING today
 *                 (i.e. up to and including the last day of the previous month)
 *   any other day → script exits without generating a report
 *
 * The saved search itself has no date filter — the trandate window filter added at runtime here
 * is the sole date restriction applied to the results.
 *
 * Saved search columns expected (matched by custom label, not internal field ID):
 *   StartDate     — Accounting Period : Start Date (grouped)  → ReportPeriod/StartDate
 *   EndDate       — Accounting Period : End Date   (grouped)  → ReportPeriod/EndDate
 *   InvoiceID     — Vendor Bill Reference No. (grouped)         → PaymentsReport/Invoice/InvoiceID
 *   IssueDate     — Vendor Bill Date (grouped)                → PaymentsReport/Invoice/IssueDate
 *   PaymentDate   — Bill Payment Date (grouped)               → PaymentsReport/Invoice/Payment/Date
 *   TaxItem       — Tax Item (grouped, not used in the output XML)
 *   TaxRate       — Tax Item : Rate (grouped)                 → SubTotals/TaxPercent
 *   CurrencyCode  — Currency (grouped)                        → SubTotals/CurrencyCode
 *   Amount        — Amount (summed)                           → SubTotals/Amount
 *
 * Each search result row is one (vendor bill, payment date, tax rate) combination; rows are grouped
 * into one <Invoice> element per (bill, payment date) with one <SubTotals> per tax rate.
 *
 * Sender and Issuer blocks use fixed values: Sender is the Basware PDP, Issuer is Pret (France) SAS.
 *
 * Script Parameters (defined on the Script record in NetSuite):
 *   custscript_pret_api_url_vbb              Free-form text            — API endpoint URL
 *   custscript_pret_oauth_token_url_vbb      Free-form text            — OAuth2 token endpoint URL (client_credentials grant)
 *   custscript_pret_oauth_client_id_vbb      Free-form text            — OAuth2 client_id
 *   custscript_pret_oauth_client_secret_vbb  Free-form Text (Password) — OAuth2 client_secret
 *   custscript_pret_oauth_scope_vbb          Free-form text            — OAuth2 scope
 *   custscript_pret_api_doc_type_vbb         Free-form text            — Value sent as the X-Pret-Document-Type header
 *   custscript_pret_ubl_folder_vbb           Integer                   — File Cabinet folder ID for XML files
 *   custscript_pret_today_is_vbb             Date                      — 'Today is' (testing only): when set, the
 *                                                                        script runs as if today were this date (e.g.
 *                                                                        the 1st, 11th or 21st). Leave blank in production.
 */
define(['N/search', 'N/file', 'N/https', 'N/runtime', 'N/format', 'N/encode', 'N/log'],
(search, file, https, runtime, format, encode, log) => {

    const SEARCH_ID = 'customsearch_pret_france_bills_b2b';

    // ── execute ──────────────────────────────────────────────────────────────
    function execute(context) {
        try {
            const script      = runtime.getCurrentScript();
            const apiUrl       = script.getParameter({ name: 'custscript_pret_api_url_vbb' });
            const tokenUrl     = script.getParameter({ name: 'custscript_pret_oauth_token_url_vbb' });
            const clientId     = script.getParameter({ name: 'custscript_pret_oauth_client_id_vbb' });
            const clientSecret = script.getParameter({ name: 'custscript_pret_oauth_client_secret_vbb' });
            const scope        = script.getParameter({ name: 'custscript_pret_oauth_scope_vbb' });
            const apiDocType   = script.getParameter({ name: 'custscript_pret_api_doc_type_vbb' });
            const folderId    = parseInt(script.getParameter({ name: 'custscript_pret_ubl_folder_vbb' }), 10);

            if (!folderId || isNaN(folderId)) throw new Error('custscript_pret_ubl_folder_vbb parameter is not set on the deployment');

            const oauthConfigured = !!(tokenUrl && clientId && clientSecret && scope);
            log.audit('B2B BILLS REPORT START', `Deployment: ${script.deploymentId} | url set: ${!!apiUrl} | oauth configured: ${oauthConfigured} | docType: ${apiDocType || '(empty)'} | folderId: ${folderId}`);

            const todayOverride = script.getParameter({ name: 'custscript_pret_today_is_vbb' });
            const today = resolveToday(todayOverride);
            log.debug('B2B BILLS REPORT TODAY RESOLVED', `Today: ${fmtYYYYMMDD(today)} (day of month: ${today.getDate()}) | simulated: ${!!todayOverride}`);

            const window = resolveWindow(today);
            if (!window) {
                log.audit('B2B BILLS REPORT SKIPPED', `Today (${fmtYYYYMMDD(today)}) is not the 1st, 11th or 21st — nothing to run`);
                return;
            }
            log.audit('B2B BILLS REPORT WINDOW', `Today: ${fmtYYYYMMDD(today)} | Window: ${fmtYYYYMMDD(window.start)} - ${fmtYYYYMMDD(window.end)}`);

            log.audit('B2B BILLS REPORT SEARCH START', `Search: ${SEARCH_ID} | Filter trandate within: ${toFilterDate(window.start)} - ${toFilterDate(window.end)}`);
            const payments = runSearch(window);
            log.audit('B2B BILLS REPORT SEARCH RESULTS', `Rows returned: ${payments.length}`);
            if (payments.length === 0) {
                log.audit('B2B BILLS REPORT SKIPPED', `No results for window ${fmtYYYYMMDD(window.start)} - ${fmtYYYYMMDD(window.end)}`);
                return;
            }
            payments.forEach((p, i) => log.debug('B2B BILLS REPORT ROW', `#${i + 1} | Invoice: ${p.invoiceId} | IssueDate: ${p.issueDate} | Date: ${p.date} | TaxPercent: ${p.taxPercent} | Currency: ${p.currencyCode} | Amount: ${p.amount}`));

            const rptId = `RPT-${today.getFullYear()}-${pad2(today.getDate())}${pad2(today.getMonth() + 1)}`;
            log.audit('B2B BILLS REPORT ID', `RPT ID: ${rptId}`);

            const invoices = groupPaymentsByInvoice(payments);
            log.debug('B2B BILLS REPORT GROUPED', `Rows: ${payments.length} | Invoice elements: ${invoices.length}`);

            const nowStamp = nowTimestamp();
            const xml = buildReportXml(rptId, invoices, nowStamp);
            log.debug('B2B BILLS REPORT XML BUILT', `Length: ${xml.length} chars`);

            const fileName = `${nowStamp.slice(2, 8)}_B2BBillsReport_RPT_${nowStamp.slice(-4)}.xml`;
            log.audit('B2B BILLS REPORT FILE SAVING', `File: ${fileName} | Folder: ${folderId}`);
            const xmlFile = file.create({
                name:     fileName,
                fileType: file.Type.XMLDOC,
                contents: xml,
                folder:   folderId
            });
            const fileId = xmlFile.save();
            log.audit('B2B BILLS REPORT FILE SAVED', `File: ${fileName} | File ID: ${fileId}`);

            if (apiUrl && oauthConfigured && apiDocType) {
                try {
                    const bearerToken = getBearerToken(tokenUrl, clientId, clientSecret, scope);
                    log.debug('B2B BILLS REPORT TOKEN CLAIMS', describeJwt(bearerToken));
                    log.audit('B2B BILLS REPORT API CALLING', `POST ${apiUrl}`);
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
                        log.audit('B2B BILLS REPORT API SENT', `Status: ${response.code}`);
                    } else {
                        log.error('B2B BILLS REPORT API FAILED', `Status: ${response.code} | Body: ${response.body}`);
                    }
                } catch (apiErr) {
                    log.error('B2B BILLS REPORT API FAILED', `Name: ${apiErr.name} | Message: ${apiErr.message} | Stack: ${apiErr.stack}`);
                }
            } else {
                log.error('B2B BILLS REPORT API SKIPPED', `Missing parameters — url: ${!!apiUrl} | oauth configured: ${oauthConfigured} | docType: ${!!apiDocType}`);
            }

            log.audit('B2B BILLS REPORT COMPLETE', `RPT ID: ${rptId} | File ID: ${fileId} | Invoices: ${invoices.length}`);

        } catch (e) {
            log.error('B2B BILLS REPORT FAILED', `${e.message}\n${e.stack}`);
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

    function toFilterDate(d) {
        return format.format({ value: d, type: format.Type.DATE });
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
    function runSearch(window) {
        const loadedSearch = search.load({ id: SEARCH_ID });
        loadedSearch.filters.push(search.createFilter({
            name:     'trandate',
            operator: search.Operator.WITHIN,
            values:   [toFilterDate(window.start), toFilterDate(window.end)]
        }));

        const labelMap = {};
        loadedSearch.columns.forEach(col => { if (col.label) labelMap[col.label] = col; });
        log.debug('B2B BILLS REPORT SEARCH COLUMNS', `Labels found: ${Object.keys(labelMap).join(', ')}`);

        const required = ['StartDate', 'EndDate', 'InvoiceID', 'IssueDate', 'PaymentDate', 'TaxRate', 'CurrencyCode', 'Amount'];
        for (const label of required) {
            if (!labelMap[label]) throw new Error(`Saved search ${SEARCH_ID} is missing a column labeled "${label}"`);
        }

        const payments = [];
        const pagedData = loadedSearch.runPaged({ pageSize: 1000 });
        log.debug('B2B BILLS REPORT SEARCH PAGED', `Total pages: ${pagedData.pageRanges.length} | Total count reported: ${pagedData.count}`);
        for (let p = 0; p < pagedData.pageRanges.length; p++) {
            const page = pagedData.fetch({ index: p });
            log.debug('B2B BILLS REPORT PAGE FETCHED', `Page: ${p + 1}/${pagedData.pageRanges.length} | Rows: ${page.data.length}`);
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

    // Decodes the JWT payload (no signature check) and returns a one-line summary of the claims
    // an API gateway typically validates. Never logs the token or the secret itself.
    function describeJwt(token) {
        try {
            const parts = String(token || '').split('.');
            if (parts.length < 2) return `Not a JWT (length ${String(token || '').length})`;
            let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
            while (b64.length % 4) b64 += '=';
            const json = encode.convert({ string: b64, inputEncoding: encode.Encoding.BASE_64, outputEncoding: encode.Encoding.UTF_8 });
            const c = JSON.parse(json);
            return `aud: ${c.aud} | iss: ${c.iss} | tid: ${c.tid} | appid: ${c.appid || c.azp} | scp: ${c.scp} | roles: ${c.roles} | ver: ${c.ver} | exp: ${c.exp} | token length: ${token.length}`;
        } catch (e) {
            return `Could not decode token: ${e.message}`;
        }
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
    // of SubTotals — a bill/payment can split across multiple tax rates (same shape as the B2B
    // payments report, where one Payment carries e.g. a 20% and a 10% SubTotals).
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
        const first = invoices[0];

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
            <RoleCode>BY</RoleCode>
            <URIUniversalCommunication>
                <URIID>pretfranceaccounts@pret.com</URIID>
            </URIUniversalCommunication>
        </Issuer>
    </ReportDocument>

    <PaymentsReport>
        <ReportPeriod>
            <StartDate>${first.reportStartDate}</StartDate>
            <EndDate>${first.reportEndDate}</EndDate>
        </ReportPeriod>${invoicesXml}
    </PaymentsReport>
</Report>`;
    }

    return { execute };
});

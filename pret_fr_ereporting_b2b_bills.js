/**
 * @NApiVersion 2.1
 * @NScriptType ScheduledScript
 *
 * Version history (date = commit date):
 *   v0.1.0  (2026-12-04) - Initial draft, not yet tested in SB1: B2B Bills Transactions Report
 *                          (TransactionsReport, per Basware's B2B-Invoices.xml template) from saved
 *                          search customsearch_pret_france__b2b_bills_rep; one <Invoice> per bill
 *                          with Seller, Buyer (Pret FR83533214003), MonetaryTotal and TaxSubTotal per
 *                          rate; Issuer RoleCode BY; _vbt parameters; 1st/11th/21st windows and
 *                          'Today is' test override as in the payments report; output file
 *                          YYMMDD_AP_B2B_Bills_RPT_HHMM.xml. Cross-border (non-FR vendor) selection
 *                          is done in the saved search, not in the script.
 *
 * Builds a B2B Bills (Vendor Bill) Transactions Report XML from a saved search, saves it to the
 * File Cabinet and sends it via HTTPS API. Same construction as pret_fr_ereporting_b2b_payments.js,
 * but reports the bills themselves (one <Invoice> per bill, with totals and a VAT breakdown)
 * rather than the payments made against them.
 *
 * Intended deployment schedule: runs on the 1st, 11th and 21st of every month. Since NetSuite's
 * scheduled-script recurrence UI cannot express "1st/11th/21st" directly, deploy this with a
 * Daily recurrence and let the script itself skip any day that isn't 1, 11 or 21 (see resolveWindow).
 *
 * Reporting window (based on "today"):
 *   today = 11  → trandate between the 1st  and the 10th of the current month (inclusive)
 *   today = 21  → trandate between the 11th and the 20th of the current month (inclusive)
 *   today = 1   → trandate between the 21st of the previous month and the last day of the previous month
 *   any other day → script exits without generating a report
 *
 * The saved search should have no date filter — the trandate window filter added at runtime here
 * is the sole date restriction applied to the results. On a vendor bill search trandate is the
 * bill date, which is the right basis for a transactions report.
 *
 * Saved search: one row per (vendor bill, tax rate), Summary search. Columns are matched by custom
 * label, not internal field ID. Required columns (the script stops if one is missing):
 *   StartDate          — Accounting Period : Start Date (grouped) → ReportPeriod/StartDate
 *   EndDate            — Accounting Period : End Date   (grouped) → ReportPeriod/EndDate
 *   InvoiceID          — Vendor Bill Reference No. (grouped)      → Invoice/ID
 *   IssueDate          — Vendor Bill Date (grouped)               → Invoice/IssueDate
 *   CurrencyCode       — Currency (grouped)                       → Invoice/CurrencyCode, MonetaryTotal/TaxAmount@CurrencyCode
 *   SellerVAT          — Vendor : Tax Number (grouped)            → Seller/CompanyId, Seller/TaxRegistrationId
 *   SellerCountry      — Vendor : Country, ISO 2-letter (grouped) → Seller/PostalAddress/CountryId
 *   TaxRate            — Tax Item : Rate (grouped)                → TaxSubTotal/TaxCategory/Percent
 *   TaxableAmount      — Amount, net of tax (summed)              → TaxSubTotal/TaxableAmount
 *   TaxAmount          — Tax Amount (summed)                      → TaxSubTotal/TaxAmount
 *
 * Optional columns (the element is left out of the XML when the column is missing or blank):
 *   InternalId         — Internal ID (grouped): grouping key; without it rows group by InvoiceID + SellerVAT + IssueDate
 *   TypeCode           — Invoice/TypeCode (default 380; e.g. a formula returning 381 for vendor credits)
 *   DueDate            — Due Date                                 → Invoice/DueDate
 *   TaxDueDateTypeCode — Invoice/TaxDueDateTypeCode (UNTDID 2005: 3 invoice date, 35 delivery date, 432 payment date)
 *   NoteSubject, NoteContent                                      → Invoice/IncludedNote
 *   BusinessProcessID, BusinessProcessType                        → Invoice/BusinessProcess
 *   PONumber, PODate   — Created From : Number / Date             → Invoice/ReferencedDocument
 *   SellerCompanyId    — Seller/CompanyId when it differs from the VAT number (defaults to SellerVAT)
 *   SellerTaxRepVAT                                               → Invoice/SellerTaxRepresentative
 *   DeliveryDate, DeliveryLine1, DeliveryLine2, DeliveryLine3, DeliveryCity,
 *   DeliveryPostcode, DeliveryRegion, DeliveryCountry             → Invoice/Delivery
 *   PeriodStart, PeriodEnd                                        → Invoice/InvoicePeriod
 *   TaxCategoryCode    — e.g. S / Z / E / AE (grouped)            → TaxSubTotal/TaxCategory/Code
 *   TaxExemptionReason, TaxExemptionReasonCode                    → TaxSubTotal/TaxCategory
 *
 * MonetaryTotal (TaxExclusiveAmount, TaxAmount) is the sum of the bill's TaxSubTotal rows.
 * AllowanceCharge is not produced in this draft (TBC: NetSuite has no header-level charge on bills).
 *
 * Fixed party details:
 *   Sender — Basware Oyj (0238 / 1771), RoleCode WK, france.pdp@basware.com
 *   Issuer — Pret (France) SAS (0002 / SIREN 533214003), RoleCode BY, pretfranceaccounts@pret.com
 *   Buyer  — Pret (France) SAS on every <Invoice>: VAT FR83533214003, country FR
 *
 * Script Parameters (defined on the Script record in NetSuite). Same set as the payments report,
 * with the _vbt suffix — parameter IDs are account-wide, so the _vbb IDs cannot be reused:
 *   custscript_pret_api_url_vbt              Free-form text            — API endpoint URL
 *   custscript_pret_oauth_token_url_vbt      Free-form text            — OAuth2 token endpoint URL (client_credentials grant)
 *   custscript_pret_oauth_client_id_vbt      Free-form text            — OAuth2 client_id
 *   custscript_pret_oauth_client_secret_vbt  Free-form Text (Password) — OAuth2 client_secret
 *   custscript_pret_oauth_scope_vbt          Free-form text            — OAuth2 scope
 *   custscript_pret_api_doc_type_vbt         Free-form text            — Value sent as the X-Pret-Document-Type header
 *   custscript_pret_ubl_folder_vbt           Integer                   — File Cabinet folder ID for XML files
 *   custscript_pret_today_is_vbt             Date                      — 'Today is' (testing only): when set, the
 *                                                                        script runs as if today were this date (e.g.
 *                                                                        the 1st, 11th or 21st). Leave blank in production.
 */
define(['N/search', 'N/file', 'N/https', 'N/runtime', 'N/format', 'N/encode', 'N/log'],
(search, file, https, runtime, format, encode, log) => {

    const SEARCH_ID = 'customsearch_pret_france__b2b_bills_rep';

    const DEFAULT_TYPE_CODE = '380';

    const SENDER = {
        id: '1771', schemeId: '0238', name: 'Basware Oyj', roleCode: 'WK', uri: 'france.pdp@basware.com'
    };
    const ISSUER = {
        id: '533214003', schemeId: '0002', name: 'Pret (France) SAS', roleCode: 'BY', uri: 'pretfranceaccounts@pret.com'
    };
    const BUYER = {
        vat: 'FR83533214003', countryId: 'FR'
    };

    const REQUIRED_LABELS = ['StartDate', 'EndDate', 'InvoiceID', 'IssueDate', 'CurrencyCode',
                             'SellerVAT', 'SellerCountry', 'TaxRate', 'TaxableAmount', 'TaxAmount'];

    // ── execute ──────────────────────────────────────────────────────────────
    function execute(context) {
        try {
            const script       = runtime.getCurrentScript();
            const apiUrl       = script.getParameter({ name: 'custscript_pret_api_url_vbt' });
            const tokenUrl     = script.getParameter({ name: 'custscript_pret_oauth_token_url_vbt' });
            const clientId     = script.getParameter({ name: 'custscript_pret_oauth_client_id_vbt' });
            const clientSecret = script.getParameter({ name: 'custscript_pret_oauth_client_secret_vbt' });
            const scope        = script.getParameter({ name: 'custscript_pret_oauth_scope_vbt' });
            const apiDocType   = script.getParameter({ name: 'custscript_pret_api_doc_type_vbt' });
            const folderId     = parseInt(script.getParameter({ name: 'custscript_pret_ubl_folder_vbt' }), 10);

            if (!folderId || isNaN(folderId)) throw new Error('custscript_pret_ubl_folder_vbt parameter is not set on the deployment');

            const oauthConfigured = !!(tokenUrl && clientId && clientSecret && scope);
            log.audit('B2B BILLS TRX START', `Deployment: ${script.deploymentId} | url set: ${!!apiUrl} | oauth configured: ${oauthConfigured} | docType: ${apiDocType || '(empty)'} | folderId: ${folderId}`);

            const todayOverride = script.getParameter({ name: 'custscript_pret_today_is_vbt' });
            const today = resolveToday(todayOverride);
            log.debug('B2B BILLS TRX TODAY RESOLVED', `Today: ${fmtYYYYMMDD(today)} (day of month: ${today.getDate()}) | simulated: ${!!todayOverride}`);

            const window = resolveWindow(today);
            if (!window) {
                log.audit('B2B BILLS TRX SKIPPED', `Today (${fmtYYYYMMDD(today)}) is not the 1st, 11th or 21st — nothing to run`);
                return;
            }
            log.audit('B2B BILLS TRX WINDOW', `Today: ${fmtYYYYMMDD(today)} | Window: ${fmtYYYYMMDD(window.start)} - ${fmtYYYYMMDD(window.end)}`);

            log.audit('B2B BILLS TRX SEARCH START', `Search: ${SEARCH_ID} | Filter trandate within: ${toFilterDate(window.start)} - ${toFilterDate(window.end)}`);
            const rows = runSearch(window);
            log.audit('B2B BILLS TRX SEARCH RESULTS', `Rows returned: ${rows.length}`);
            if (rows.length === 0) {
                log.audit('B2B BILLS TRX SKIPPED', `No results for window ${fmtYYYYMMDD(window.start)} - ${fmtYYYYMMDD(window.end)}`);
                return;
            }
            rows.forEach((r, i) => log.debug('B2B BILLS TRX ROW', `#${i + 1} | Invoice: ${r.invoiceId} | IssueDate: ${r.issueDate} | Seller: ${r.sellerVat} (${r.sellerCountry}) | Rate: ${r.taxPercent} | Taxable: ${r.taxableAmount} | Tax: ${r.taxAmount} | Currency: ${r.currencyCode}`));

            const rptId = `RPT-${today.getFullYear()}-${pad2(today.getDate())}${pad2(today.getMonth() + 1)}`;
            log.audit('B2B BILLS TRX ID', `RPT ID: ${rptId}`);

            const invoices = groupRowsByInvoice(rows);
            log.debug('B2B BILLS TRX GROUPED', `Rows: ${rows.length} | Invoice elements: ${invoices.length}`);

            const nowStamp = nowTimestamp();
            const xml = buildReportXml(rptId, invoices, nowStamp);
            log.debug('B2B BILLS TRX XML BUILT', `Length: ${xml.length} chars`);

            const fileName = `${nowStamp.slice(2, 8)}_AP_B2B_Bills_RPT_${nowStamp.slice(-4)}.xml`;
            log.audit('B2B BILLS TRX FILE SAVING', `File: ${fileName} | Folder: ${folderId}`);
            const xmlFile = file.create({
                name:     fileName,
                fileType: file.Type.XMLDOC,
                contents: xml,
                folder:   folderId
            });
            const fileId = xmlFile.save();
            log.audit('B2B BILLS TRX FILE SAVED', `File: ${fileName} | File ID: ${fileId}`);

            if (apiUrl && oauthConfigured && apiDocType) {
                try {
                    const bearerToken = getBearerToken(tokenUrl, clientId, clientSecret, scope);
                    log.debug('B2B BILLS TRX TOKEN CLAIMS', describeJwt(bearerToken));
                    log.audit('B2B BILLS TRX API CALLING', `POST ${apiUrl}`);
                    const response = https.post({
                        url:  apiUrl,
                        body: xml,
                        headers: {
                            'Content-Type':         'application/xml',
                            'Authorization':        `Bearer ${bearerToken}`,
                            'X-Pret-Document-Type': apiDocType
                        }
                    });
                    if (response.code >= 200 && response.code < 300) {
                        log.audit('B2B BILLS TRX API SENT', `Status: ${response.code}`);
                    } else {
                        log.error('B2B BILLS TRX API FAILED', `Status: ${response.code} | Body: ${response.body}`);
                    }
                } catch (apiErr) {
                    log.error('B2B BILLS TRX API FAILED', `Name: ${apiErr.name} | Message: ${apiErr.message} | Stack: ${apiErr.stack}`);
                }
            } else {
                log.error('B2B BILLS TRX API SKIPPED', `Missing parameters — url: ${!!apiUrl} | oauth configured: ${oauthConfigured} | docType: ${!!apiDocType}`);
            }

            log.audit('B2B BILLS TRX COMPLETE', `RPT ID: ${rptId} | File ID: ${fileId} | Invoices: ${invoices.length}`);

        } catch (e) {
            log.error('B2B BILLS TRX FAILED', `${e.message}\n${e.stack}`);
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

    // today=11 -> 1st-10th | today=21 -> 11th-20th | today=1 -> prev month 21st..end | else null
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
        log.debug('B2B BILLS TRX SEARCH COLUMNS', `Labels found: ${Object.keys(labelMap).join(', ')}`);

        for (const label of REQUIRED_LABELS) {
            if (!labelMap[label]) throw new Error(`Saved search ${SEARCH_ID} is missing a column labeled "${label}"`);
        }

        // Text for list/record columns, raw value otherwise; '' when the column isn't in the search.
        const txt  = (row, label) => {
            const col = labelMap[label];
            if (!col) return '';
            const v = row.getText(col) || row.getValue(col);
            return (v === null || v === undefined || v === '- None -') ? '' : String(v).trim();
        };
        const date = (row, label) => labelMap[label] ? searchDateToYYYYMMDD(row.getValue(labelMap[label])) : '';
        const num  = (row, label) => cleanNumber(labelMap[label] ? row.getValue(labelMap[label]) : 0);

        const rows = [];
        const pagedData = loadedSearch.runPaged({ pageSize: 1000 });
        log.debug('B2B BILLS TRX SEARCH PAGED', `Total pages: ${pagedData.pageRanges.length} | Total count reported: ${pagedData.count}`);
        for (let p = 0; p < pagedData.pageRanges.length; p++) {
            const page = pagedData.fetch({ index: p });
            log.debug('B2B BILLS TRX PAGE FETCHED', `Page: ${p + 1}/${pagedData.pageRanges.length} | Rows: ${page.data.length}`);
            page.data.forEach(row => {
                const sellerVat = txt(row, 'SellerVAT');
                rows.push({
                    internalId:         txt(row, 'InternalId'),
                    reportStartDate:    date(row, 'StartDate'),
                    reportEndDate:      date(row, 'EndDate'),
                    invoiceId:          txt(row, 'InvoiceID'),
                    issueDate:          date(row, 'IssueDate'),
                    typeCode:           txt(row, 'TypeCode') || DEFAULT_TYPE_CODE,
                    currencyCode:       txt(row, 'CurrencyCode'),
                    dueDate:            date(row, 'DueDate'),
                    taxDueDateTypeCode: txt(row, 'TaxDueDateTypeCode'),
                    noteSubject:        txt(row, 'NoteSubject'),
                    noteContent:        txt(row, 'NoteContent'),
                    bpId:               txt(row, 'BusinessProcessID'),
                    bpTypeId:           txt(row, 'BusinessProcessType'),
                    poNumber:           txt(row, 'PONumber'),
                    poDate:             date(row, 'PODate'),
                    sellerCompanyId:    txt(row, 'SellerCompanyId') || sellerVat,
                    sellerVat:          sellerVat,
                    sellerCountry:      txt(row, 'SellerCountry'),
                    sellerTaxRepVat:    txt(row, 'SellerTaxRepVAT'),
                    delivery: {
                        date:      date(row, 'DeliveryDate'),
                        line1:     txt(row, 'DeliveryLine1'),
                        line2:     txt(row, 'DeliveryLine2'),
                        line3:     txt(row, 'DeliveryLine3'),
                        city:      txt(row, 'DeliveryCity'),
                        postcode:  txt(row, 'DeliveryPostcode'),
                        region:    txt(row, 'DeliveryRegion'),
                        countryId: txt(row, 'DeliveryCountry')
                    },
                    periodStart:        date(row, 'PeriodStart'),
                    periodEnd:          date(row, 'PeriodEnd'),
                    taxPercent:         num(row, 'TaxRate'),
                    taxableAmount:      num(row, 'TaxableAmount'),
                    taxAmount:          num(row, 'TaxAmount'),
                    taxCategoryCode:    txt(row, 'TaxCategoryCode'),
                    exemptionReason:    txt(row, 'TaxExemptionReason'),
                    exemptionReasonCode: txt(row, 'TaxExemptionReasonCode')
                });
            });
        }
        return rows;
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

    const INDENT = '    ';

    // One element on its own line, or '' when the value is blank (optional elements are left out).
    function el(depth, tag, value, attrs) {
        if (value === null || value === undefined || value === '') return '';
        const a = attrs ? Object.keys(attrs).map(k => ` ${k}="${esc(attrs[k])}"`).join('') : '';
        return `\n${INDENT.repeat(depth)}<${tag}${a}>${esc(value)}</${tag}>`;
    }

    // A wrapper element around already-built children, or '' when it has no children.
    function block(depth, tag, children) {
        if (!children) return '';
        return `\n${INDENT.repeat(depth)}<${tag}>${children}\n${INDENT.repeat(depth)}</${tag}>`;
    }

    function amt(n) {
        return (Math.round(n * 100) / 100).toFixed(2);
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

    // Groups flat search rows (one per bill + tax rate) into one entry per bill, carrying an array
    // of tax subtotals and the bill totals summed from them.
    function groupRowsByInvoice(rows) {
        const map = new Map();
        const order = [];
        rows.forEach(r => {
            const key = r.internalId || `${r.invoiceId}|${r.sellerVat}|${r.issueDate}`;
            if (!map.has(key)) {
                map.set(key, Object.assign({}, r, { subtotals: [], taxExclusiveAmount: 0, totalTaxAmount: 0 }));
                order.push(key);
            }
            const inv = map.get(key);
            inv.subtotals.push({
                taxPercent:          r.taxPercent,
                taxableAmount:       r.taxableAmount,
                taxAmount:           r.taxAmount,
                taxCategoryCode:     r.taxCategoryCode,
                exemptionReason:     r.exemptionReason,
                exemptionReasonCode: r.exemptionReasonCode
            });
            inv.taxExclusiveAmount += r.taxableAmount;
            inv.totalTaxAmount     += r.taxAmount;
        });
        return order.map(key => map.get(key));
    }

    // ── Report XML builder ───────────────────────────────────────────────────
    function buildInvoiceXml(inv) {
        const d = 3;   // children of <Invoice>

        const note = block(d, 'IncludedNote',
            el(d + 1, 'Subject', inv.noteSubject) + el(d + 1, 'Content', inv.noteContent));

        const businessProcess = block(d, 'BusinessProcess',
            el(d + 1, 'ID', inv.bpId) + el(d + 1, 'TypeID', inv.bpTypeId));

        const referencedDoc = inv.poNumber
            ? block(d, 'ReferencedDocument', el(d + 1, 'ID', inv.poNumber) + el(d + 1, 'IssueDate', inv.poDate))
            : '';

        const seller = block(d, 'Seller',
            el(d + 1, 'CompanyId', inv.sellerCompanyId, { schemeId: 'VAT' }) +
            el(d + 1, 'TaxRegistrationId', inv.sellerVat, { qualifyingId: 'VAT' }) +
            block(d + 1, 'PostalAddress', el(d + 2, 'CountryId', inv.sellerCountry)));

        const buyer = block(d, 'Buyer',
            el(d + 1, 'CompanyId', BUYER.vat, { schemeId: 'VAT' }) +
            el(d + 1, 'TaxRegistrationId', BUYER.vat, { qualifyingId: 'VAT' }) +
            block(d + 1, 'PostalAddress', el(d + 2, 'CountryId', BUYER.countryId)));

        const taxRep = block(d, 'SellerTaxRepresentative',
            el(d + 1, 'TaxRegistrationId', inv.sellerTaxRepVat, { schemeId: 'VAT' }));

        const dl = inv.delivery;
        const location = block(d + 1, 'Location',
            el(d + 2, 'LineOne', dl.line1) + el(d + 2, 'LineTwo', dl.line2) + el(d + 2, 'LineThree', dl.line3) +
            el(d + 2, 'CityName', dl.city) + el(d + 2, 'PostalZone', dl.postcode) +
            el(d + 2, 'CountrySubentity', dl.region) + el(d + 2, 'CountryId', dl.countryId));
        const delivery = block(d, 'Delivery', el(d + 1, 'Date', dl.date) + location);

        const invoicePeriod = block(d, 'InvoicePeriod',
            el(d + 1, 'StartDate', inv.periodStart) + el(d + 1, 'EndDate', inv.periodEnd));

        const monetaryTotal = block(d, 'MonetaryTotal',
            el(d + 1, 'TaxExclusiveAmount', amt(inv.taxExclusiveAmount)) +
            el(d + 1, 'TaxAmount', amt(inv.totalTaxAmount), { CurrencyCode: inv.currencyCode }));

        const taxSubTotals = inv.subtotals.map(st => block(d, 'TaxSubTotal',
            el(d + 1, 'TaxableAmount', amt(st.taxableAmount)) +
            el(d + 1, 'TaxAmount', amt(st.taxAmount)) +
            block(d + 1, 'TaxCategory',
                el(d + 2, 'Code', st.taxCategoryCode) +
                el(d + 2, 'Percent', amt(st.taxPercent)) +
                el(d + 2, 'TaxExemptionReason', st.exemptionReason) +
                el(d + 2, 'TaxExemptionReasonCode', st.exemptionReasonCode)))).join('');

        return block(2, 'Invoice',
            el(d, 'ID', inv.invoiceId) +
            el(d, 'IssueDate', inv.issueDate) +
            el(d, 'TypeCode', inv.typeCode) +
            el(d, 'CurrencyCode', inv.currencyCode) +
            el(d, 'DueDate', inv.dueDate) +
            el(d, 'TaxDueDateTypeCode', inv.taxDueDateTypeCode) +
            note + businessProcess + referencedDoc + seller + buyer + taxRep +
            delivery + invoicePeriod + monetaryTotal + taxSubTotals);
    }

    function buildReportXml(rptId, invoices, nowStamp) {
        const first = invoices[0];
        const invoicesXml = invoices.map(buildInvoiceXml).join('\n');

        return `<?xml version="1.0" encoding="UTF-8"?>
<Report>
    <ReportDocument>
        <Id>${esc(rptId)}</Id>
        <Name>B2B Bills Transactions Report</Name>
        <IssueDateTime>
            <DateTimeString>${nowStamp}</DateTimeString>
        </IssueDateTime>
        <TypeCode>IN</TypeCode>
        <Sender>
            <Id schemeId="${SENDER.schemeId}">${SENDER.id}</Id>
            <Name>${esc(SENDER.name)}</Name>
            <RoleCode>${SENDER.roleCode}</RoleCode>
            <URIUniversalCommunication>
                <URIID>${esc(SENDER.uri)}</URIID>
            </URIUniversalCommunication>
        </Sender>
        <Issuer>
            <Id schemeId="${ISSUER.schemeId}">${ISSUER.id}</Id>
            <Name>${esc(ISSUER.name)}</Name>
            <RoleCode>${ISSUER.roleCode}</RoleCode>
            <URIUniversalCommunication>
                <URIID>${esc(ISSUER.uri)}</URIID>
            </URIUniversalCommunication>
        </Issuer>
    </ReportDocument>

    <TransactionsReport>
        <ReportPeriod>
            <StartDate>${first.reportStartDate}</StartDate>
            <EndDate>${first.reportEndDate}</EndDate>
        </ReportPeriod>
${invoicesXml}
    </TransactionsReport>
</Report>`;
    }

    return { execute };
});

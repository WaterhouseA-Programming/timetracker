/**
 * invoice-template.js: turns an invoice + a brand profile into a document.
 *
 * Pure functions only: no DOM, no Firestore, no app state. The settings preview,
 * the invoice preview and the PDF all render through invoiceHtml(), so they
 * cannot drift apart.
 *
 * Nothing about any particular agency belongs in this file. Every name, colour
 * and detail comes from the brand profile, which is stored per install.
 */

// Only these fonts can be chosen, so a profile can never inject CSS.
export const FONTS = {
  arial:      { label: 'Arial',         css: 'Arial, Helvetica, sans-serif' },
  georgia:    { label: 'Georgia',       css: 'Georgia, "Times New Roman", serif' },
  inter:      { label: 'Inter',         css: 'Inter, Arial, sans-serif',            google: 'Inter:wght@400;600;700' },
  lato:       { label: 'Lato',          css: 'Lato, Arial, sans-serif',             google: 'Lato:wght@400;700' },
  montserrat: { label: 'Montserrat',    css: 'Montserrat, Arial, sans-serif',       google: 'Montserrat:wght@400;600;700' },
  opensans:   { label: 'Open Sans',     css: '"Open Sans", Arial, sans-serif',      google: 'Open+Sans:wght@400;600;700' },
  merri:      { label: 'Merriweather',  css: 'Merriweather, Georgia, serif',        google: 'Merriweather:wght@400;700' },
};

export const LAYOUTS = {
  classic: 'Classic (logo left, coloured rule)',
  banner:  'Banner (coloured header)',
  minimal: 'Minimal (no colour blocks)',
};

// The shape of a brand profile. `max` bounds free text.
const TEXT_FIELDS = {
  billingName: 120, billingEmail: 160, billingAddress: 500, billingPrefix: 20,
  phone: 60, website: 160, companyNumber: 60, registeredIn: 120, vatNumber: 60,
  bankDetails: 500, footerNote: 500,
};

// A safe, neutral starting point for an agency that has set nothing.
export const BRAND_DEFAULTS = {
  accent: '#333333', font: 'arial', layout: 'classic', logo: '',
  vatRate: 0, paymentTermsDays: 14,
};

const isColour = v => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);
const isLogo   = v => typeof v === 'string' && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(v);
const clampNum = (v, min, max, fallback) => {
  const n = Number(v);
  return v === '' || v === null || v === undefined || !Number.isFinite(n) ? fallback : Math.min(max, Math.max(min, n));
};

// Whitelists every field, so a profile from a file or the database is safe to use.
export function normaliseBrand(raw) {
  const b = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const [key, max] of Object.entries(TEXT_FIELDS)) {
    out[key] = typeof b[key] === 'string' ? b[key].trim().slice(0, max) : '';
  }
  out.accent = isColour(b.accent) ? b.accent.toLowerCase() : BRAND_DEFAULTS.accent;
  out.font   = Object.hasOwn(FONTS, b.font) ? b.font : BRAND_DEFAULTS.font;
  out.layout = Object.hasOwn(LAYOUTS, b.layout) ? b.layout : BRAND_DEFAULTS.layout;
  out.logo   = isLogo(b.logo) ? b.logo : '';
  out.vatRate          = clampNum(b.vatRate, 0, 100, BRAND_DEFAULTS.vatRate);
  out.paymentTermsDays = Math.round(clampNum(b.paymentTermsDays, 0, 365, BRAND_DEFAULTS.paymentTermsDays));
  return out;
}

// ── Money and dates ───────────────────────────────────────────────────────────
export const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// Line amounts are rounded first, so the column always adds up to the subtotal.
export function invoiceTotals(lineItems, vatRate) {
  const subtotal = round2(lineItems.reduce((a, l) => a + l.amount, 0));
  const vat      = round2(subtotal * (vatRate || 0) / 100);
  return { subtotal, vat, total: round2(subtotal + vat) };
}

// 'YYYY-MM-DD' in, 'YYYY-MM-DD' out. Done in UTC so clock changes cannot shift it.
export function addDays(isoDate, days) {
  const d = new Date(isoDate + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Reads the number after the prefix, so digits in a prefix ("NP26-") are ignored.
export function nextInvoiceNumber(prefix, existingNumbers) {
  const used = existingNumbers.map(n => parseInt(String(n || '').match(/(\d+)$/)?.[1] || '0', 10));
  return `${prefix}${String(Math.max(0, ...used) + 1).padStart(3, '0')}`;
}

function fmtDate(isoDate) {
  if (!isoDate) return '';
  return new Date(isoDate + 'T00:00:00Z')
    .toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

// ── Rendering ─────────────────────────────────────────────────────────────────
function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
const lines = s => esc(s).replace(/\r?\n/g, '<br>');

// Black or white, whichever reads better on the chosen colour (WCAG luminance).
export function textOn(hex) {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (lum + 0.05) / 0.05 > 1.05 / (lum + 0.05) ? '#1a1a1a' : '#ffffff';
}

function companyLine(b) {
  return [
    b.billingName,
    b.companyNumber && `Company No. ${b.companyNumber}`,
    b.registeredIn && `Registered in ${b.registeredIn}`,
    b.vatNumber && `VAT No. ${b.vatNumber}`,
  ].filter(Boolean).map(esc).join('&nbsp; | &nbsp;');
}

// Repeated on every page by printToPDF, which fills in the two page-number spans.
export function invoiceFooterHtml(rawBrand) {
  const b = normaliseBrand(rawBrand);
  return `<div style="width:100%;margin:0 16mm;padding-top:6px;border-top:1px solid #e8e8e8;display:flex;justify-content:space-between;gap:16px;font:8px ${esc(FONTS[b.font].css)};color:#777">
    <span>${companyLine(b)}</span>
    <span style="white-space:nowrap">Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>
  </div>`;
}

/**
 * inv: { number, date, dueDate, dateFrom, dateTo, customerName, customerAddress,
 *        currency, vatRate, subtotal, vat, total,
 *        lineItems: [{ description, quantity, unit, rate, amount }] }
 * opts.screen adds the page footer inline, since only the PDF has real pages.
 */
export function invoiceHtml(inv, rawBrand, opts = {}) {
  const b     = normaliseBrand(rawBrand);
  const font  = FONTS[b.font];
  const sym   = esc(inv.currency || '£');
  const money = n => sym + Number(n || 0).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const contact = [b.phone, b.billingEmail, b.website].filter(Boolean).map(esc).join('&nbsp; | &nbsp;');
  const isVat   = (inv.vatRate || 0) > 0;

  const rows = (inv.lineItems || []).map(l => `
    <tr><td>${lines(l.description)}</td>
      <td class="r">${Number(l.quantity).toLocaleString('en-GB', { maximumFractionDigits: 2 })}${l.unit === 'hours' ? ' hrs' : ''}</td>
      <td class="r">${money(l.rate)}</td><td class="r">${money(l.amount)}</td></tr>`).join('');

  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data:">
<title>${esc(inv.number)}</title>
${font.google ? `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${font.google}&display=swap">` : ''}
<style>
*{box-sizing:border-box;margin:0;padding:0}
@page{size:A4}
html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{font-family:${font.css};font-size:13px;line-height:1.5;color:#1a1a1a;background:#fff}
body.screen{padding:56px 60px;min-height:1123px;display:flex;flex-direction:column}
.head{display:flex;justify-content:space-between;align-items:flex-end;gap:24px;padding-bottom:12px;margin-bottom:30px;border-bottom:2px solid ${b.accent}}
.logo{display:block;max-width:220px;max-height:76px}
.name{font-size:24px;font-weight:700}
.contact{font-size:11px;color:#777;text-align:right}
.banner .head{align-items:center;background:${b.accent};color:${textOn(b.accent)};border:0;padding:20px 24px}
.banner .contact{color:inherit}
.banner .logo{background:#fff;padding:8px 12px;border-radius:4px}
.minimal .head{border-color:#e0e0e0;border-width:1px}
h1{font-size:28px;line-height:1.2;font-weight:700;margin-bottom:22px}
.meta{display:flex;justify-content:space-between;gap:32px;margin-bottom:30px}
.label{font-size:11px;color:#777;margin-bottom:2px}
.strong{font-weight:700}
.facts{display:grid;grid-template-columns:auto auto;gap:3px 18px;align-content:start}
.facts dt{color:#777}.facts dd{text-align:right}
table{width:100%;border-collapse:collapse;margin-bottom:18px}
th{text-align:left;font-size:12px;font-weight:700;padding:9px 12px}
thead tr{background:${b.accent};color:${textOn(b.accent)}}
.minimal thead tr{background:none;color:#1a1a1a}
.minimal th{border-bottom:1px solid #1a1a1a;padding-left:0}
td{padding:10px 12px;border-bottom:1px solid #e8e8e8;vertical-align:top;overflow-wrap:anywhere}
.minimal td:first-child{padding-left:0}
.r{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
tr,.totals,.pay{break-inside:avoid}
.totals{margin-left:auto;width:280px}
.totals div{display:flex;justify-content:space-between;padding:4px 12px;font-variant-numeric:tabular-nums}
.totals .due{border-top:2px solid ${b.layout === 'minimal' ? '#1a1a1a' : b.accent};margin-top:6px;padding-top:10px;font-size:18px;font-weight:700}
.pay{margin-top:34px;display:flex;gap:40px}
.pay>div{flex:1}
.note{margin-top:24px;color:#555}
.foot{margin-top:auto;padding-top:8px;border-top:1px solid #e8e8e8;font-size:10px;color:#777}
</style></head><body class="${b.layout}${opts.screen ? ' screen' : ''}">
<div class="head">
  ${b.logo ? `<img class="logo" src="${b.logo}" alt="${esc(b.billingName)}">` : `<div class="name">${esc(b.billingName)}</div>`}
  <div class="contact">${contact}${b.billingAddress ? `${contact ? '<br>' : ''}${lines(b.billingAddress)}` : ''}</div>
</div>
<h1>Invoice</h1>
<div class="meta">
  <div><div class="label">Bill to</div><div class="strong">${esc(inv.customerName)}</div>${lines(inv.customerAddress)}</div>
  <dl class="facts">
    <dt>Invoice number</dt><dd class="strong">${esc(inv.number)}</dd>
    <dt>Invoice date</dt><dd>${fmtDate(inv.date)}</dd>
    ${inv.dueDate ? `<dt>Payment due</dt><dd class="strong">${fmtDate(inv.dueDate)}</dd>` : ''}
    ${inv.dateFrom && inv.dateTo ? `<dt>Work period</dt><dd>${fmtDate(inv.dateFrom)} to ${fmtDate(inv.dateTo)}</dd>` : ''}
  </dl>
</div>
<table><thead><tr><th>Description</th><th class="r">Quantity</th><th class="r">Price</th><th class="r">Amount</th></tr></thead>
<tbody>${rows}</tbody></table>
<div class="totals">
  ${isVat ? `<div><span>Subtotal</span><span>${money(inv.subtotal)}</span></div><div><span>VAT (${esc(inv.vatRate)}%)</span><span>${money(inv.vat)}</span></div>` : ''}
  <div class="due"><span>Total due</span><span>${money(inv.total)}</span></div>
</div>
${b.bankDetails ? `<div class="pay"><div><div class="label">Payment details</div>${lines(b.bankDetails)}</div>
  <div><div class="label">Payment reference</div><span class="strong">${esc(inv.number)}</span></div></div>` : ''}
${b.footerNote ? `<div class="note">${lines(b.footerNote)}</div>` : ''}
${opts.screen ? `<div style="height:40px"></div><div class="foot">${companyLine(b)}</div>` : ''}
</body></html>`;
}

// Invented data for the settings preview.
export function sampleInvoice(brand, currency) {
  const lineItems = [
    { description: 'Website development, instalment 1 of 3', quantity: 1, unit: '', rate: 100, amount: 100 },
    { description: 'Support', quantity: 2.5, unit: 'hours', rate: 40, amount: 100 },
  ];
  const vatRate = normaliseBrand(brand).vatRate;
  const date = new Date().toISOString().slice(0, 10);
  return {
    number: `${normaliseBrand(brand).billingPrefix || 'INV-'}001`, date,
    dueDate: addDays(date, normaliseBrand(brand).paymentTermsDays),
    customerName: 'Example Customer Ltd', customerAddress: '1 High Street\nExampletown\nEX1 1EX',
    currency, vatRate, lineItems, ...invoiceTotals(lineItems, vatRate),
  };
}

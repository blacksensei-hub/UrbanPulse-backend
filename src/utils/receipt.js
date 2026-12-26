import PDFDocument from 'pdfkit';
import { getSettings } from './settingsCache.js';
import { siteHost } from './site.js';
import { vatLabel } from './vat.js';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FONT_REGULAR = path.join(__dirname, '../assets/fonts/DejaVuSans.ttf');
const FONT_BOLD = path.join(__dirname, '../assets/fonts/DejaVuSans-Bold.ttf');

// Not "UrbanPulse Ltd": nothing confirms the business is registered as a
// limited company, and a receipt is the wrong place to guess. Email and
// address come from Admin → Settings at generation time.
const BUSINESS_DEFAULTS = {
  name:    'UrbanPulse',
  address: 'Accra, Ghana',
  email:   'noreply.urbanpulse0@gmail.com',
};

// Anything else was paid through Paystack.
const PAYMENT_LABELS = { cod: 'Cash on Delivery', manual_cash: 'Cash', manual_momo: 'Mobile Money' };

const ACCENT = '#D85A30';
const TEXT   = '#1A1A1A';
const MUTED  = '#6B6B66';
const BORDER = '#E5E5E0';

function formatGHS(amount) {
  const [int, dec] = Number(amount || 0).toFixed(2).split('.');
  return `GH₵ ${int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${dec}`;
}

/**
 * Generates an A4 PDF receipt for a paid order.
 *
 * @param {object} order         - Full order row from the orders table
 * @param {object[]} items       - Rows from order_items
 * @param {object|null} user     - { name, email } from users table (or null for guest)
 * @param {{ cameOff?: [string, number][] }} options - whatCameOff() in creditAndPoints.js
 * @returns {Promise<Buffer>}
 */
export async function generateReceiptPDF(order, items, user, { cameOff = [] } = {}) {
  let settings = {};
  try { settings = await getSettings(); } catch { /* fall back to defaults */ }
  const BUSINESS = {
    name:    settings.store_name       || BUSINESS_DEFAULTS.name,
    address: settings.business_address || BUSINESS_DEFAULTS.address,
    email:   settings.support_email    || BUSINESS_DEFAULTS.email,
  };
  return new Promise((resolve, reject) => {
    // PDFKit starts a new page for any text below the bottom margin, also for
    // every line of the footer. So there's no margin, and a page ends where this
    // file says. The pages are kept until it's known how many there are.
    const doc    = new PDFDocument({ size: 'A4', margins: { top: 50, left: 50, right: 50, bottom: 0 }, bufferPages: true });
    const chunks = [];
    doc.on('data', c  => chunks.push(c));
    doc.on('end',  () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // Real font with a Cedi-sign (₵) glyph — PDFKit's standard Helvetica doesn't have one.
    doc.registerFont('Sans', FONT_REGULAR);
    doc.registerFont('Sans-Bold', FONT_BOLD);

    // Text that may be too long for one row. The rows are `pitch` points apart.
    function rowsOf(text, size, width, pitch) {
      const options = { width, lineGap: pitch - doc.font('Sans').fontSize(size).currentLineHeight(true) };
      return {
        height: doc.heightOfString(text, options),
        draw: (x, y, color) => doc.font('Sans').fontSize(size).fillColor(color).text(text, x, y, options),
      };
    }

    // ── Top of every page: wordmark, "RECEIPT" and the order number ───────────
    function pageTop() {
      doc.font('Sans-Bold').fontSize(20).fillColor(TEXT)
         .text('urban', 50, 52, { continued: true });
      doc.fillColor(ACCENT).text('pulse');

      doc.font('Sans').fontSize(8).fillColor(MUTED)
         .text('RECEIPT', 50, 52, { align: 'right', width: 495 });
      doc.font('Courier-Bold').fontSize(11).fillColor(TEXT)
         .text(order.order_number, 50, 63, { align: 'right', width: 495 });

      doc.moveTo(50, 90).lineTo(545, 90).strokeColor(BORDER).lineWidth(1).stroke();
    }
    pageTop();

    // ── From / Bill-to blocks ─────────────────────────────────────────────────
    const rawAddr = order.shipping_address;
    const addr    = typeof rawAddr === 'string' ? JSON.parse(rawAddr) : (rawAddr ?? {});

    const customerName  = addr?.name  || user?.name  || order.email || 'Customer';
    const customerEmail = user?.email || order.email || '';
    const addrLines     = [
      addr?.line1,
      addr?.line2,
      [addr?.city, addr?.state].filter(Boolean).join(', '),
      addr?.zip,
      addr?.country,
    ].filter(Boolean);

    const IY = 104;
    const from   = rowsOf([BUSINESS.name, BUSINESS.address, BUSINESS.email].join('\n'), 9, 240, 12);
    const billTo = rowsOf([customerName, customerEmail, ...addrLines].filter(Boolean).join('\n'), 9, 235, 12);

    doc.font('Sans-Bold').fontSize(8).fillColor(MUTED).text('FROM', 50, IY);
    from.draw(50, IY + 13, MUTED);
    doc.font('Sans-Bold').fontSize(8).fillColor(MUTED).text('BILL TO', 310, IY);
    billTo.draw(310, IY + 13, MUTED);

    // ── Order meta row ────────────────────────────────────────────────────────
    const MY = IY + Math.max(13 + from.height, 13 + billTo.height, 55) + 12;
    doc.moveTo(50, MY).lineTo(545, MY).strokeColor(BORDER).lineWidth(0.5).stroke();

    const orderDate    = new Date(order.created_at).toLocaleDateString('en-GB', {
      day: '2-digit', month: 'long', year: 'numeric',
    });
    const paymentLabel = Number(order.total) > 0 ? PAYMENT_LABELS[order.payment_method] ?? 'Paystack' : 'Nothing left to pay';
    const statusText   = (order.status || '').replace(/_/g, ' ');

    doc.font('Sans').fontSize(8.5).fillColor(MUTED)
       .text(
         `Order date: ${orderDate}   ·   Payment: ${paymentLabel}   ·   Status: ${statusText}`,
         50, MY + 9, { width: 495 }
       );

    // ── Line items table ──────────────────────────────────────────────────────
    const COL = { item: 50, qty: 340, unit: 390, total: 470 };

    // Returns where the first item goes.
    function tableHead(y) {
      doc.font('Sans-Bold').fontSize(8).fillColor(MUTED);
      doc.text('ITEM',  COL.item,  y);
      doc.text('QTY',   COL.qty,   y);
      doc.text('UNIT',  COL.unit,  y);
      doc.text('TOTAL', COL.total, y);
      doc.moveTo(50, y + 14).lineTo(545, y + 14).strokeColor(BORDER).lineWidth(0.5).stroke();
      return y + 22;
    }

    // Where the footer starts. Its last line ends half an inch from the edge of
    // the paper, for printers that can't get closer.
    const FY = doc.page.height - 80;

    // An item that doesn't fit above the footer starts the next page. The last
    // one takes the totals with it, so they're never on a page by themselves.
    const totalsHeight = 18 + 14 * (3 + cameOff.length) + 8 + 18;
    let ry = tableHead(MY + 32);
    for (const [i, it] of items.entries()) {
      const lineTotal   = Number(it.unit_price) * it.quantity;
      const variantRaw  = (it.variant_description || '').trim().replace(/^\/+|\/+$/g, '').trim();
      const name        = rowsOf(it.product_name, 9, 275, 12);
      const variant     = variantRaw && rowsOf(variantRaw, 8, 275, 10);
      const height      = name.height + (variant ? variant.height : 0) + 8;

      if (ry + height + (i === items.length - 1 ? totalsHeight : 0) > FY) {
        doc.addPage();
        pageTop();
        ry = tableHead(IY);
      }

      name.draw(COL.item, ry, TEXT);
      if (variant) variant.draw(COL.item, ry + name.height, MUTED);

      doc.font('Sans').fontSize(9).fillColor(TEXT)
         .text(String(it.quantity),        COL.qty,   ry)
         .text(formatGHS(it.unit_price),   COL.unit,  ry)
         .text(formatGHS(lineTotal),       COL.total, ry);

      ry += height;
    }

    // ── Totals block ──────────────────────────────────────────────────────────
    doc.moveTo(50, ry + 6).lineTo(545, ry + 6).strokeColor(BORDER).lineWidth(0.5).stroke();

    const subtotal = Number(order.subtotal);
    const shipping = Number(order.shipping_cost);
    const tax      = Number(order.tax);
    const total    = Number(order.total);

    const TX = 360;
    let ty = ry + 18;

    function totRow(label, value, bold = false) {
      doc.font(bold ? 'Sans-Bold' : 'Sans')
         .fontSize(bold ? 10 : 9)
         .fillColor(bold ? TEXT : MUTED)
         .text(label, TX, ty)
         .text(value, TX, ty, { align: 'right', width: 185 });
      ty += bold ? 18 : 14;
    }

    totRow('Subtotal',    formatGHS(subtotal));
    totRow('Shipping',    shipping === 0 ? 'Free' : formatGHS(shipping));
    totRow(vatLabel(order, settings.tax_rate_percent), formatGHS(tax));
    for (const [what, amount] of cameOff) totRow(what, `− ${formatGHS(amount)}`);

    doc.moveTo(TX, ty).lineTo(545, ty).strokeColor(TEXT).lineWidth(0.5).stroke();
    ty += 8;
    totRow('Total', formatGHS(total), true);

    // ── Footer of every page ──────────────────────────────────────────────────
    const { count } = doc.bufferedPageRange();
    for (let page = 0; page < count; page += 1) {
      doc.switchToPage(page);
      doc.moveTo(50, FY).lineTo(545, FY).strokeColor(BORDER).lineWidth(0.5).stroke();
      doc.font('Sans').fontSize(8.5).fillColor(MUTED)
         .text('Thank you for shopping with UrbanPulse.',
               50, FY + 10, { align: 'center', width: 495 })
         .text(`Returns accepted within 30 days — see ${siteHost()}/returns-policy`,
               50, FY + 22, { align: 'center', width: 495 })
         .text(BUSINESS.email,
               50, FY + 34, { align: 'center', width: 495 });
      if (count > 1) doc.text(`Page ${page + 1} of ${count}`, 50, FY + 10, { align: 'right', width: 495 });
    }

    doc.end();
  });
}

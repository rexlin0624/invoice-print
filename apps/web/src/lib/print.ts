/**
 * 合成打印 PDF。
 *
 * 输入是内核输出的 `LayoutSpec`（唯一一份几何，单位 pt，y 轴向下），
 * 这里是**薄适配器**：只把 y 轴翻一次，不做任何排版计算。
 * 排版算两套是参考项目的坑，不要再犯。
 *
 * 三条嵌入路径：
 * 1. **矢量直通**（默认）—— 源 PDF 页原样嵌入，清晰度无损
 * 2. **矢量 + 裁剪**（开了「裁掉白边」）—— 用 PDF 的裁剪路径只露出内容区，
 *    仍然是矢量，不降清晰度
 * 3. **栅格**（黑白打印 / 老打印机兼容 / 图片票）—— 先渲染成像素再嵌
 */

import type { Invoice, LayoutSpec, Slot } from '@invoice-tool/core';
import {
  clampCopies,
  guardFormula,
  guardLongDigits,
  INVOICE_KIND_LABEL,
  invoiceTotal,
  signedAmount,
} from '@invoice-tool/core';
import type { PDFEmbeddedPage, PDFImage, PDFPage } from 'pdf-lib';
import {
  PDFDocument,
  StandardFonts,
  closePath,
  clip,
  degrees,
  endPath,
  lineTo,
  moveTo,
  popGraphicsState,
  pushGraphicsState,
  rgb,
} from 'pdf-lib';

import { renderInvoiceCard } from './card';
import type { PrintFallback } from './fallback';
import { fallbackReasonOf } from './fallback';
import type { IntakeItem } from './intake';
import { sourcePage } from './pages';
import { rasterizeImage, rasterizePage } from './raster';
import { isDesktop, logLine, printDocument } from './shell';

export interface ComposeOptions {
  cutLines: boolean;
  pageNumbers: boolean;
  /** 老打印机兼容：整页栅格化，重建成「纯图片 PDF」 */
  rasterCompat: boolean;
  /** 黑白打印：栅格化 + 阈值化 */
  blackWhite: boolean;
  /** 栅格化分辨率，默认 200 */
  dpi?: number;
  /**
   * 整版打印几份（1 = 只打一份）。
   *
   * **整份页面重复**，不是单张票重复 —— 一页 2 张、共 3 页、2 份 = 6 页，
   * 每份都是一套完整且顺序一致的票。缺省 1，越界由 `MAX_COPIES` 夹住。
   */
  copies?: number;
  /** 逐步进度（栅格化比较慢，需要给用户反馈） */
  onProgress?: (done: number, total: number) => void;
}

export interface ComposedPdf {
  bytes: Uint8Array;
  pageCount: number;
  /** 没能印成票面原样、退化成信息卡的票（**不能静默**：UI 必须告诉用户） */
  fallbacks: PrintFallback[];
}

type Card = { png: Uint8Array; widthPt: number; heightPt: number };

/** 已渲染过的信息卡按「id@尺寸」缓存，避免同一张票多页重复画 */
const cardCache = new Map<string, Promise<Card>>();

function cardFor(item: IntakeItem, slot: Slot): Promise<Card> {
  const key = `${item.id}@${Math.round(slot.contentW)}x${Math.round(slot.contentH)}`;
  const hit = cardCache.get(key);
  if (hit) return hit;
  const task = renderInvoiceCard(item.invoice, slot.contentW, slot.contentH);
  cardCache.set(key, task);
  return task;
}

/** 内核 y 向下 → PDF y 向上（唯一的坐标系翻转点） */
function flipY(pageHeight: number, slotY: number, slotH: number): number {
  return pageHeight - (slotY + slotH);
}

/**
 * 把源 PDF 的某一页嵌进输出文档（**每个源页只嵌一次**）。
 *
 * 为什么要单独拆出来：多份打印时同一页要画 N 次。每次 `embedPage` 都会在输出里
 * 复制一份页面内容 —— 3 份就是 3 倍体积，还顺带把 `PDFDocument.load` 重跑 N 遍。
 * 所以缓存的是**嵌入后的页对象**，画 N 次只是引用同一份 XObject。
 */
async function embedSourcePage(
  out: PDFDocument,
  source: Uint8Array,
  pageIndex: number,
): Promise<PDFEmbeddedPage | undefined> {
  let src: PDFDocument;
  try {
    src = await PDFDocument.load(source, { ignoreEncryption: true, updateMetadata: false });
  } catch (err) {
    // 嵌不进去就退回信息卡（卡片是 canvas 画的，一定能出图）
    console.warn('[print] 内嵌源页面失败，改用信息卡：', err);
    return undefined;
  }

  const first = src.getPages()[pageIndex] ?? src.getPages()[0];
  if (!first) {
    console.warn('[print] 源 PDF 没有页面');
    return undefined;
  }
  return out.embedPage(first);
}

/**
 * 把已嵌入的源页面铺进槽位（矢量）。
 *
 * 旋转 90° 的推导：pdf-lib 的 rotate 是绕 (x, y) 逆时针旋转；内容本地占 (w,h)，
 * 旋转后包围盒是 x∈[-h,0]、y∈[0,w]。要让它落在 x∈[L,L+h]、y∈[B,B+w]，
 * 原点要放在 (L+h, B)，并传**未旋转**的 (w,h)。
 *
 * 裁剪的推导（只在 `box` 存在时走）：先把**整页**按 `s` 缩放到槽位内容区，
 * 再让源页面的 (box.x, box.y) 正好落在内容区左上角，最后用裁剪路径只露出内容区。
 * 这样「裁掉白边」仍然是矢量的，不必栅格化。
 */
function drawEmbedded(
  page: PDFPage,
  embedded: PDFEmbeddedPage,
  slot: Slot,
  pageHeight: number,
  srcWidth: number,
  srcHeight: number,
  box?: { x: number; y: number; w: number; h: number },
): void {
  const bottom = flipY(pageHeight, slot.contentY, slot.contentH);

  if (box) {
    const s = slot.contentW / box.w;
    const left = slot.contentX;
    const top = pageHeight - slot.contentY;
    const clipBottom = bottom;

    page.pushOperators(
      pushGraphicsState(),
      moveTo(left, clipBottom),
      lineTo(left + slot.contentW, clipBottom),
      lineTo(left + slot.contentW, clipBottom + slot.contentH),
      lineTo(left, clipBottom + slot.contentH),
      closePath(),
      clip(),
      endPath(),
    );
    page.drawPage(embedded, {
      x: left - box.x * s,
      y: top - (srcHeight - box.y) * s,
      width: srcWidth * s,
      height: srcHeight * s,
    });
    page.pushOperators(popGraphicsState());
    return;
  }

  if (slot.rotation === 90) {
    page.drawPage(embedded, {
      x: slot.contentX + slot.contentW,
      y: bottom,
      width: srcWidth * slot.scale,
      height: srcHeight * slot.scale,
      rotate: degrees(90),
    });
  } else {
    page.drawPage(embedded, {
      x: slot.contentX,
      y: bottom,
      width: slot.contentW,
      height: slot.contentH,
    });
  }
}

/** 栅格化一张票的某一页并嵌入（**每个源页只做一次**，多份打印共用同一张图） */
async function rasterImageFor(
  out: PDFDocument,
  item: IntakeItem,
  slot: Slot,
  options: ComposeOptions,
): Promise<PDFImage | undefined> {
  const pageIndex = sourcePage(item, slot.page);
  const box = item.crop ?? undefined;
  const raster =
    item.visual === 'image'
      ? await rasterizeImage(item.data, { blackWhite: options.blackWhite, ...(box ? { box } : {}) })
      : await rasterizePage(item.data, pageIndex, {
          dpi: options.dpi ?? 200,
          blackWhite: options.blackWhite,
          ...(box ? { box } : {}),
        });
  if (!raster) return undefined;
  return raster.mime === 'image/png'
    ? out.embedPng(raster.bytes)
    : out.embedJpg(raster.bytes);
}

/** 把已嵌入的位图铺进槽位 */
function drawRasterImage(page: PDFPage, image: PDFImage, slot: Slot, pageHeight: number): void {
  page.drawImage(image, {
    x: slot.contentX,
    y: flipY(pageHeight, slot.contentY, slot.contentH),
    width: slot.contentW,
    height: slot.contentH,
  });
}

export async function composePrintPdf(
  items: readonly IntakeItem[],
  spec: LayoutSpec,
  options: ComposeOptions,
): Promise<ComposedPdf> {
  const out = await PDFDocument.create();
  out.setProducer('发票工具');
  out.setCreator('发票工具');

  /** 按 id 去重：一张多页票的每个槽位都会走到这里，只记一次 */
  const fallbackById = new Map<string, PrintFallback>();

  const byId = new Map(items.map((it) => [it.id, it]));
  const font = await out.embedFont(StandardFonts.Helvetica);

  /**
   * 整版份数。**整份页面重复**，不是单张票重复（见 `ComposeOptions.copies`）。
   * 走内核的 `clampCopies`：`Math.max(1, Math.min(N, Math.round(NaN)))` 是 NaN，
   * 循环一次都不跑 —— pdf-lib 的 `save()` 会补一张空白 A4，症状是「打出来一张白纸」。
   */
  const copies = clampCopies(options.copies);

  /**
   * 嵌入缓存：源页 / 位图各一份。
   *
   * 只在**一次合成内部**有效（对象属于这份 `out`），所以不用模块级缓存。
   * 有它，第 2..N 份几乎是免费的，输出体积也不会随份数翻倍。
   */
  const embeddedPages = new Map<string, Promise<PDFEmbeddedPage | undefined>>();
  const embeddedImages = new Map<string, Promise<PDFImage | undefined>>();
  const embeddedCards = new Map<string, Promise<PDFImage>>();

  const slots = spec.pages.reduce((n, p) => n + p.slots.length, 0);
  const totalSlots = slots * copies;
  let done = 0;
  const rasterizeAll = options.rasterCompat || options.blackWhite;

  for (let copy = 0; copy < copies; copy++) {
    for (const pageSpec of spec.pages) {
      const page = out.addPage([pageSpec.width, pageSpec.height]);

      for (const slot of pageSpec.slots) {
        const item = byId.get(slot.id);
        if (!item) {
          // 槽位指向一张已经不在 items 里的票（理论上不会）：照样计数，
          // 否则进度条永远差最后一格
          done += 1;
          options.onProgress?.(done, totalSlots);
          continue;
        }

        const pageIndex = sourcePage(item, slot.page);
        let drawn = false;
        if (item.embeddable && item.data.byteLength > 0) {
          if (item.visual === 'image' || rasterizeAll) {
            const box = item.crop ?? undefined;
            const key = [
              'i',
              item.id,
              pageIndex,
              options.blackWhite ? 'bw' : 'color',
              String(options.dpi ?? 200),
              box ? `${box.x},${box.y},${box.w},${box.h}` : 'full',
            ].join('#');
            let task = embeddedImages.get(key);
            if (!task) {
              task = rasterImageFor(out, item, slot, options);
              embeddedImages.set(key, task);
            }
            const image = await task;
            if (image) {
              drawRasterImage(page, image, slot, pageSpec.height);
              drawn = true;
            }
          } else {
            const key = `p#${item.id}#${pageIndex}`;
            let task = embeddedPages.get(key);
            if (!task) {
              task = embedSourcePage(out, item.data, pageIndex);
              embeddedPages.set(key, task);
            }
            const embedded = await task;
            if (embedded) {
              drawEmbedded(
                page,
                embedded,
                slot,
                pageSpec.height,
                item.width,
                item.height,
                item.crop ?? undefined,
              );
              drawn = true;
            }
          }
        }

        if (!drawn) {
          // 走信息卡。这是**降级**，不是正常路径 —— 必须记下来给 UI 复述一遍。
          // 早先这里静默画卡：用户拿到的纸上是一张只有号码/金额的小卡片，
          // 直到贴票时才发现「这不是发票」。
          const reason = fallbackReasonOf(item) ?? 'embed-failed';
          fallbackById.set(item.id, {
            id: item.id,
            fileName: item.invoice.fileName,
            reason,
          });
          // 信息卡也要缓存：否则 N 份就 embedPng N 次，一张卡片 PNG 能让体积翻 N 倍
          const cardKey = `${item.id}@${Math.round(slot.contentW)}x${Math.round(slot.contentH)}`;
          let cardTask = embeddedCards.get(cardKey);
          if (!cardTask) {
            cardTask = cardFor(item, slot).then((card) => out.embedPng(card.png));
            embeddedCards.set(cardKey, cardTask);
          }
          const png = await cardTask;
          page.drawImage(png, {
            x: slot.contentX,
            y: flipY(pageSpec.height, slot.contentY, slot.contentH),
            width: slot.contentW,
            height: slot.contentH,
          });
        }

        if (options.cutLines) {
          page.drawRectangle({
            x: slot.x,
            y: flipY(pageSpec.height, slot.y, slot.h),
            width: slot.w,
            height: slot.h,
            borderColor: rgb(0.72, 0.75, 0.79),
            borderWidth: 0.5,
            borderDashArray: [3, 3],
          });
        }

        // 进度按**槽位**走，降级成信息卡的槽位也算 —— 早先只在可嵌入的分支里 +1，
        // 一批全是 OFD/XML 的票会让进度条永远停在 0/N。
        done += 1;
        options.onProgress?.(done, totalSlots);
      }

      if (options.pageNumbers) {
        // 页码按**每一份内部**编号：每份都是一套完整的 1..N，方便按份对账
        const label = `${pageSpec.index + 1} / ${spec.pageCount}`;
        page.drawText(label, {
          x: (pageSpec.width - font.widthOfTextAtSize(label, 9)) / 2,
          y: 18,
          size: 9,
          font,
          color: rgb(0.55, 0.58, 0.62),
        });
      }
    }
  }

  const fallbacks = [...fallbackById.values()];
  if (fallbacks.length > 0) {
    logLine(
      `print fallback ${fallbacks.length}/${items.length}: ` +
        fallbacks.map((f) => `${f.fileName}(${f.reason})`).join(' | '),
    );
  }

  const bytes = await out.save();
  return { bytes, pageCount: out.getPageCount(), fallbacks };
}

/**
 * 打印。两条路：
 * - **桌面版**：字节交给 Rust 写临时文件再交给系统（macOS/Linux `lp`，Windows `-Verb Print`；
 *   指定了打印机就直发那台 —— Windows 上靠 SumatraPDF）。
 *   桌面端不能学网页版用隐藏 iframe：`window.print()` 打的是当前界面不是合成 PDF，
 *   而且 WKWebView / WebView2 里 iframe 根本渲染不了 PDF 流。
 * - **网页版**：隐藏 iframe 调系统打印对话框；不支持时退化成「新标签页打开 PDF，自己按 ⌘P」。
 */
export interface PrintResult {
  ok: boolean;
  /** 给用户看的一句话（成功时报出打印机名） */
  message: string;
  /** 桌面端才有：临时 PDF 的路径（失败时拿它「用系统程序打开」） */
  path?: string;
}

export async function printPdf(
  bytes: Uint8Array,
  fileName: string,
  printer?: string,
): Promise<PrintResult> {
  if (isDesktop()) {
    const outcome = await printDocument(bytes, fileName, printer);
    logLine(
      `print ${outcome.ok ? 'ok' : 'failed'}: ${outcome.message}` +
        (printer ? ` (printer=${printer})` : ''),
    );
    return { ok: outcome.ok, message: outcome.message, path: outcome.path };
  }
  printViaBrowser(bytes, fileName);
  return { ok: true, message: '已调起浏览器打印' };
}

function printViaBrowser(bytes: Uint8Array, fileName: string): void {
  const blob = new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);

  const iframe = document.createElement('iframe');
  iframe.setAttribute('title', fileName);
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  iframe.src = url;

  let opened = false;
  iframe.onload = () => {
    try {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
      opened = true;
    } catch {
      opened = false;
    }
    window.setTimeout(() => {
      iframe.remove();
      URL.revokeObjectURL(url);
    }, 60_000);
  };

  document.body.appendChild(iframe);

  // 4 秒内没成功调起对话框就退化
  window.setTimeout(() => {
    if (opened) return;
    iframe.remove();
    URL.revokeObjectURL(url);
    window.open(url, '_blank');
  }, 4000);
}

/** 导出清单 CSV（Excel 可直接打开；发票号码强制文本，避免变成科学计数法） */
export function invoicesToCsv(invoices: readonly Invoice[]): string {
  const header = [
    '文件名',
    '票种',
    '发票号码',
    '发票代码',
    '开票日期',
    '销售方',
    '销售方税号',
    '购买方',
    '购买方税号',
    '不含税金额',
    '税额',
    '价税合计',
    '价税合计(大写)',
  ];
  const esc = (v: string): string => `"${v.replace(/"/g, '""')}"`;

  /**
   * 所有**文本**单元格都先过 `guardFormula`：文件名、销售方、大写金额都来自**别人给的文件**，
   * 一句 `=HYPERLINK(...)` 就能在「导出 Excel」时变成执行入口。
   *
   * 然后再做长数字串保护（`="123…"`）—— 顺序不能反：
   * 先包成公式文本的话，`guardFormula` 就看不到前导危险字符了。
   */
  const text = (v: string): string => guardLongDigits(guardFormula(v));

  const yuan = (cents: number | undefined): string =>
    cents === undefined ? '' : (cents / 100).toFixed(2);

  /**
   * 金额列**不能**过 `guardFormula`：红字发票是负数，`-123.45` 会被加个前导单引号
   * 变成文本 `'-123.45`，Excel 里再也不能求和/排序。这列不是外部文本，
   * 是 `toFixed(2)` 拼出来的 `-?\d+\.\d{2}`，本身就没有公式注入的可能。
   */
  const money = (cents: number | undefined): string => esc(yuan(cents));

  // 不含税金额与税额也要按红冲方向取负：`xlsx` 那条导出（`buildExportTable`）走的是
  // 同一个 `signedAmount`。这里若原样取 `inv.amount`，同一张「小写漏了负号」的红冲票，
  // 两条导出会给出相反的不含税金额与税额符号 —— 对着两张表核账的人会以为哪边算错了。
  const rows = invoices.map((inv) =>
    [
      esc(text(inv.fileName)),
      esc(text(INVOICE_KIND_LABEL[inv.kind] ?? inv.kind)),
      esc(text(inv.invoiceNo ?? '')),
      esc(text(inv.invoiceCode ?? '')),
      esc(text(inv.issueDate ?? '')),
      esc(text(inv.sellerName ?? '')),
      esc(text(inv.sellerTaxId ?? '')),
      esc(text(inv.buyerName ?? '')),
      esc(text(inv.buyerTaxId ?? '')),
      money(inv.amount === undefined ? undefined : signedAmount(inv, inv.amount)),
      money(inv.tax === undefined ? undefined : signedAmount(inv, inv.tax)),
      money(invoiceTotal(inv)),
      esc(text(inv.totalInWords ?? '')),
    ].join(','),
  );

  return `\uFEFF${header.map((v) => esc(text(v))).join(',')}\n${rows.join('\n')}\n`;
}

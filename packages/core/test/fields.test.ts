import { describe, expect, it } from 'vitest';

import type { TextToken } from '../src/text/lines';
import { buildPageText } from '../src/text/lines';
import { extractInvoiceFields, normalizeDate } from '../src/parse/fields';

/**
 * 用**实测坐标**构造一张数电票的文字层（数值抄自真实发票，见 docs/解析规则参考.md）。
 * 这样锚点逻辑可以脱离 pdfjs 被确定性测试。
 */
function tok(text: string, x: number, y: number, width: number): TextToken {
  return { text, x, y, width, height: 9 };
}

const PAGE_W = 595.28;
const PAGE_H = 396.85;

const TOKENS: TextToken[] = [
  // 头部：注意真实 PDF 里 token 顺序是内容流顺序，故意打乱以验证「按 y 分 band + 按 x 排序」
  tok('12345678901234567890', 481.88, 39.4, 90),
  tok('发票号码：', 438.02, 39.52, 45.39),
  tok('电子发票（普通发票）', 192.93, 41.4, 200.86),
  tok('成品油', 108.89, 48.63, 27),
  tok('开票日期：', 438.02, 56.74, 45.39),
  tok('2026年06月19日', 481.88, 56.74, 63),
  // 购销方（左右分栏，同一视觉行）
  tok('名称：', 32.67, 103.52, 27),
  tok('名称：', 317.55, 103.52, 27),
  tok('某某测试甲有限公司', 56.69, 103.52, 126),
  tok('某某测试乙有限公司', 340.15, 103.52, 189),
  tok('统一社会信用代码/纳税人识别号：', 32.51, 133.28, 124.19),
  tok('统一社会信用代码/纳税人识别号：', 317.39, 133.28, 124.19),
  tok('9131000000000011MK', 153.07, 133.28, 129.6),
  tok('9144000000000011MN', 437.95, 133.28, 129.6),
  // 合计
  tok('合', 58.18, 268.24, 9),
  tok('计', 103.54, 268.24, 9),
  tok('¥', 401.51, 268.24, 6.6),
  tok('52.58', 408.11, 268.24, 27),
  tok('¥', 553.41, 268.24, 6.6),
  tok('3.00', 560.01, 268.24, 22.5),
  // 价税合计
  tok('价税合计（大写）', 48.0, 285.87, 72),
  tok('伍拾伍圆伍角捌分', 178.43, 285.87, 90),
  tok('（小写）', 406.84, 285.87, 36),
  tok('¥', 440.83, 285.87, 6.6),
  tok('55.58', 447.43, 285.87, 33),
  // 开票人
  tok('开票人：', 55.35, 375.64, 27),
  tok('张三', 82.35, 375.64, 18),
];

const page = buildPageText(0, PAGE_W, PAGE_H, TOKENS);

describe('文字层分band与排序', () => {
  it('行内按 x 排序，得到阅读顺序', () => {
    const header = page.lines.find((l) => l.text.includes('发票号码'));
    expect(header?.text).toBe('电子发票（普通发票）发票号码：12345678901234567890');
  });

  it('合计行拼接正确', () => {
    const line = page.lines.find((l) => l.text.includes('合计') && !l.text.includes('价税合计'));
    expect(line?.text).toBe('合计¥52.58¥3.00');
  });

  it('价税合计行拼接正确', () => {
    const line = page.lines.find((l) => l.text.includes('价税合计'));
    expect(line?.text).toBe('价税合计（大写）伍拾伍圆伍角捌分（小写）¥55.58');
  });
});

describe('normalizeDate', () => {
  it('多种写法', () => {
    expect(normalizeDate('2026年06月19日')).toBe('2026-06-19');
    expect(normalizeDate('2026-6-9')).toBe('2026-06-09');
    expect(normalizeDate('2026/06/19')).toBe('2026-06-19');
    expect(normalizeDate('20260619')).toBe('2026-06-19');
  });

  it('非法值返回 undefined', () => {
    expect(normalizeDate('2026年13月99日')).toBeUndefined();
    expect(normalizeDate('乱七八糟')).toBeUndefined();
  });
});

describe('extractInvoiceFields（数电票版式）', () => {
  const { fields, anchors } = extractInvoiceFields([page]);

  it('票种与特定业务', () => {
    expect(fields.kind).toBe('vat-general');
    expect(fields.businessTag).toBe('成品油');
  });

  it('发票号码与开票日期', () => {
    expect(fields.invoiceNo).toBe('12345678901234567890');
    expect(fields.issueDate).toBe('2026-06-19');
  });

  it('购销方左右分栏不串栏', () => {
    expect(fields.buyerName).toBe('某某测试甲有限公司');
    expect(fields.sellerName).toBe('某某测试乙有限公司');
    expect(fields.buyerTaxId).toBe('9131000000000011MK');
    expect(fields.sellerTaxId).toBe('9144000000000011MN');
  });

  it('金额：不含税 + 税额 = 价税合计', () => {
    expect(fields.amount).toBe(5258);
    expect(fields.tax).toBe(300);
    expect(fields.total).toBe(5558);
    expect(fields.totalInWords).toBe('伍拾伍圆伍角捌分');
    expect(fields.amount! + fields.tax!).toBe(fields.total);
  });

  it('留下锚点，便于 UI 说明取数来源', () => {
    expect(anchors.invoiceNo).toContain('发票号码');
    expect(anchors.total).toContain('价税合计');
    expect(anchors.sellerName).toBe('名称：');
  });
});

describe('无文字层的页', () => {
  it('不抛异常，返回空结果', () => {
    const empty = buildPageText(0, PAGE_W, PAGE_H, []);
    const { fields } = extractInvoiceFields([empty]);
    expect(fields.invoiceNo).toBeUndefined();
    expect(fields.kind).toBe('unknown');
  });
});

/**
 * OCR 形态的文字层：tesseract 给的是**每个词的紧贴框**，
 * 中文会被切成单字，「名称：」经常拆成「名」「称」「:」，
 * 前面还可能粘着表格边框的噪声（实测拿到「|名」「称」「:」）。
 * 这几条是 M3 修的坑：修复前一张真实扫描件拼出 48 行、锚点全部失配、字段全空。
 */
describe('OCR 形态：标签被切碎 / 带噪声前缀', () => {
  it('「名」「称」「:」分成三个 token 也能命中，并按阅读顺序判购销方', () => {
    const tokens = [
      tok('名', 40, 103, 9),
      tok('称', 51, 103, 9),
      tok(':', 62, 103, 5),
      tok('某某测试甲有限公司', 70, 103, 126),
      tok('名', 320, 103, 9),
      tok('称', 331, 103, 9),
      tok(':', 342, 103, 5),
      tok('某某测试乙有限公司', 350, 103, 189),
    ];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.buyerName).toBe('某某测试甲有限公司');
    expect(fields.sellerName).toBe('某某测试乙有限公司');
  });

  it('标签前粘了边框噪声（「|名称：」）也能命中，并且取到同一 token 里的内联值', () => {
    const tokens = [
      tok('|名称：某某测试甲有限公司', 40, 103, 160),
      tok('名称：某某测试乙有限公司', 320, 103, 216),
    ];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.buyerName).toBe('某某测试甲有限公司');
    expect(fields.sellerName).toBe('某某测试乙有限公司');
  });

  it('大空档就停：不会把右栏「销售方」栏里的字吃进购买方名称', () => {
    // 实测形态：购买方名字 → 空档 → 右栏的「销」→ 右栏「名称：」
    const tokens = [
      tok('名称：', 32.67, 103.52, 27),
      tok('某某测试甲有限公司', 56.69, 103.52, 126),
      tok('销', 301.8, 103.52, 8),
      tok('名称：', 317.55, 103.52, 27),
      tok('某某测试乙有限公司', 340.15, 103.52, 189),
    ];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.buyerName).toBe('某某测试甲有限公司');
    expect(fields.sellerName).toBe('某某测试乙有限公司');
  });
});

/**
 * 老票版式的两个坑：标签不带冒号、红字票上还有「对应蓝字发票号码」。
 */
describe('老票：无冒号标签 / 对应蓝票号码 / 底部单位名称', () => {
  it('「对应蓝字发票号码」出现在本票号码之前时，也不能当成发票号码', () => {
    const tokens = [
      tok('对应蓝字发票号码', 40, 40, 72),
      tok('08876325', 301, 40, 36),
      tok('发票号码', 40, 70, 36),
      tok('08876399', 301, 70, 36),
    ];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.invoiceNo).toBe('08876399');
  });

  it('底部的「单位名称：」是落款，不能顶替销售方', () => {
    const tokens = [
      tok('名称：', 32, 103, 27),
      tok('某某测试甲有限公司', 56, 103, 126),
      tok('单位名称：某某测试乙有限公司', 38, 742, 160),
    ];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.buyerName).toBe('某某测试甲有限公司');
    expect(fields.sellerName).toBeUndefined();
  });
});

describe('只剩一个「名称：」时的归属推断', () => {
  it('位于右半栏 → 销售方（OCR 常把「销售方」认丢）', () => {
    const tokens = [
      tok('名称:', 320, 103, 27),
      tok('某某测试乙有限公司', 350, 103, 189),
    ];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.sellerName).toBe('某某测试乙有限公司');
    expect(fields.buyerName).toBeUndefined();
  });

  it('位于左半栏且没有「销售方」字样 → 购买方（单栏票的老行为）', () => {
    const tokens = [tok('名称：', 32.67, 103.52, 27), tok('某某测试甲有限公司', 56.69, 103.52, 126)];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.buyerName).toBe('某某测试甲有限公司');
    expect(fields.sellerName).toBeUndefined();
  });
});

/**
 * 真实红票的两个版式：合计与数字分两行、价税合计标签本身是乱码。
 */
describe('红票：合计换行 / 无价税合计标签', () => {
  it('「合计」在上一行、金额在下一行时，仍取到不含税金额与税额', () => {
    const tokens = [
      tok('销项负数', 40, 50, 36),
      tok('合', 50, 200, 9),
      tok('计', 95, 200, 9),
      tok('¥-353.10', 400, 210, 48),
      tok('¥-45.90', 550, 210, 42),
      tok(
        '价税合计(大写)(负数)叁佰玖拾玖圆整(小写)¥-399.00',
        40,
        225,
        480,
      ),
    ];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.amount).toBe(-35310);
    expect(fields.tax).toBe(-4590);
    expect(fields.total).toBe(-39900);
    expect(fields.totalInWords).toBe('(负数)叁佰玖拾玖圆整');
  });

  it('价税合计标签是乱码时，用带「负」的大写金额兜底（方向必须是负）', () => {
    const tokens = [
      tok('销项负数', 40, 50, 36),
      tok('（负数）贰仟陆佰陆拾圆整', 60, 287, 180),
      tok('¥-2660.00', 470, 287, 60),
    ];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.total).toBe(-266000);
    expect(fields.totalInWords).toBe('负贰仟陆佰陆拾圆整');
  });

  it('票种都认不出时，不把 20 位校验码当成发票号码', () => {
    const tokens = [
      tok('12240885121471127033', 464, 76, 120),
      tok('011002100411', 464, 29, 72),
    ];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.kind).toBe('unknown');
    expect(fields.invoiceNo).toBeUndefined();
  });
});

/**
 * 购销方两栏的**分界线**由锚点自己推（同一行两个锚点的中点），
 * 不再用「页宽一半」这个跟版式无关的常数。
 */
describe('购销方：两栏分界由锚点推出', () => {
  /** 数电票：左栏 x≈32.5、右栏 x≈317.4，页宽 595.28（一半是 297.6） */
  const taxRow = (): TextToken[] => [
    tok('统一社会信用代码/纳税人识别号：', 32.51, 133.28, 124.19),
    tok('9131000000000011MK', 153.07, 133.28, 129.6),
    tok('统一社会信用代码/纳税人识别号：', 317.39, 133.28, 124.19),
    tok('9144000000000011MN', 437.95, 133.28, 129.6),
  ];

  it('只认出左栏的「名称：」时判给购买方 —— 哪怕票面写着「销售方」', () => {
    // 关键：右栏表头「销售方」在这类票上恒存在，按「有销售方字样 → 销售方」
    // 会把左栏的购买方也判成销售方（购买方永远为空）。
    const tokens = [
      tok('电子发票（普通发票）', 192.93, 41.4, 200.86),
      tok('销售方', 480, 80, 27),
      tok('名称：', 32.67, 103.52, 27),
      tok('某某测试甲有限公司', 56.69, 103.52, 126),
      ...taxRow(),
    ];
    const { fields, anchors } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.buyerName).toBe('某某测试甲有限公司');
    expect(fields.sellerName).toBeUndefined();
    expect(anchors.buyerName).toContain('两栏分界');
  });

  it('只认出右栏的「名称：」时仍判给销售方', () => {
    const tokens = [
      tok('电子发票（普通发票）', 192.93, 41.4, 200.86),
      tok('名称：', 317.55, 103.52, 27),
      tok('某某测试乙有限公司', 340.15, 103.52, 189),
      ...taxRow(),
    ];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.sellerName).toBe('某某测试乙有限公司');
    expect(fields.buyerName).toBeUndefined();
  });

  it('两栏都认出来时，仍然左 = 购买方、右 = 销售方', () => {
    const tokens = [
      tok('电子发票（普通发票）', 192.93, 41.4, 200.86),
      tok('名称：', 32.67, 103.52, 27),
      tok('名称：', 317.55, 103.52, 27),
      tok('某某测试甲有限公司', 56.69, 103.52, 126),
      tok('某某测试乙有限公司', 340.15, 103.52, 189),
      ...taxRow(),
    ];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.buyerName).toBe('某某测试甲有限公司');
    expect(fields.sellerName).toBe('某某测试乙有限公司');
  });
});

/**
 * 两条需要坐标的交叉校验（另两条不依赖坐标的在 validate）。
 * 都**只报不改** —— 按几何交换字段是拿没验证过的规则改数据。
 */
describe('购销方：需要坐标的两条交叉校验', () => {
  it('「销货方」印在左栏、「购货方」印在右栏 → 报 party-suspect，但不改字段', () => {
    const tokens = [
      tok('销货方名称', 32.67, 103.52, 45),
      tok('甲公司', 80, 103.52, 36),
      tok('购货方名称', 317.55, 103.52, 45),
      tok('乙公司', 365, 103.52, 36),
    ];
    const { fields, issues } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    // 字段按**标签**取（标签比位置可靠），值不动
    expect(fields.sellerName).toBe('甲公司');
    expect(fields.buyerName).toBe('乙公司');
    const hit = issues.find((i) => i.code === 'party-suspect');
    expect(hit?.level).toBe('warn');
    expect(hit?.message).toContain('购买方');
    expect(hit?.message).toContain('右栏');
  });

  it('购买方的名称在左栏、税号却在右栏 → 报「可能读串了」', () => {
    // 只认出一个税号时它会被当成购买方的（index 0），而它其实在右栏 ——
    // 正是「购买方税号读到了隔壁」这个真实故障。
    const tokens = [
      tok('电子发票（普通发票）', 192.93, 41.4, 200.86),
      tok('名称：', 32.67, 103.52, 27),
      tok('名称：', 317.55, 103.52, 27),
      tok('某某测试甲有限公司', 56.69, 103.52, 126),
      tok('某某测试乙有限公司', 340.15, 103.52, 189),
      tok('统一社会信用代码/纳税人识别号：', 317.39, 133.28, 124.19),
      tok('9144000000000011MN', 437.95, 133.28, 129.6),
    ];
    const { fields, issues } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.buyerName).toBe('某某测试甲有限公司');
    expect(fields.buyerTaxId).toBe('9144000000000011MN');
    const hit = issues.find((i) => i.code === 'party-suspect');
    expect(hit?.message).toContain('购买方');
    expect(hit?.message).toContain('读串');
  });

  it('正常数电票不报这条（名称与税号都在左/右同一栏）', () => {
    const tokens = [
      tok('电子发票（普通发票）', 192.93, 41.4, 200.86),
      tok('名称：', 32.67, 103.52, 27),
      tok('名称：', 317.55, 103.52, 27),
      tok('某某测试甲有限公司', 56.69, 103.52, 126),
      tok('某某测试乙有限公司', 340.15, 103.52, 189),
      tok('统一社会信用代码/纳税人识别号：', 32.51, 133.28, 124.19),
      tok('9131000000000011MK', 153.07, 133.28, 129.6),
      tok('统一社会信用代码/纳税人识别号：', 317.39, 133.28, 124.19),
      tok('9144000000000011MN', 437.95, 133.28, 129.6),
    ];
    const { issues } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(issues.filter((i) => i.code === 'party-suspect')).toHaveLength(0);
  });
});

/**
 * 对抗测试挖出来的三个坑，钉在这里。
 */
describe('购销方：竖版/单栏票不能凭空冒出警告', () => {
  it('每行是「销货方名称 + 纳税人识别号」（标签+值，不是两栏）→ 一条警告都不该有', () => {
    // 竖版票：名称与税号挤在同一行。若把这一行当「左右两栏」取中点，
    // 就会把每一行都判成「标签在左、值在右」，凭空报「购销方读串了」。
    const tokens = [
      tok('销货方名称', 40, 200, 45),
      tok('甲公司', 90, 200, 36),
      tok('纳税人识别号：', 300, 200, 60),
      tok('9131000000000011MK', 365, 200, 130),
      tok('购货方名称', 40, 240, 45),
      tok('乙公司', 90, 240, 36),
      tok('纳税人识别号：', 300, 240, 60),
      tok('9144000000000011MN', 365, 240, 130),
    ];
    const { fields, issues } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(issues.filter((i) => i.code === 'party-suspect')).toHaveLength(0);
    expect(fields.sellerName).toBe('甲公司');
    expect(fields.buyerName).toBe('乙公司');
    // 销货方在上：税号必须跟着**自己那一行的名称**走。
    // 按阅读顺序取「第 1 个 = 购买方」会把两个税号整个对调，而且毫无提示。
    expect(fields.sellerTaxId).toBe('9131000000000011MK');
    expect(fields.buyerTaxId).toBe('9144000000000011MN');
  });

  it('购买方在上时，税号也跟着自己那一行走（配对不能把顺序弄反）', () => {
    const tokens = [
      tok('购货方名称', 40, 200, 45),
      tok('乙公司', 90, 200, 36),
      tok('纳税人识别号：', 300, 200, 60),
      tok('9144000000000011MN', 365, 200, 130),
      tok('销货方名称', 40, 240, 45),
      tok('甲公司', 90, 240, 36),
      tok('纳税人识别号：', 300, 240, 60),
      tok('9131000000000011MK', 365, 240, 130),
    ];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(fields.buyerName).toBe('乙公司');
    expect(fields.buyerTaxId).toBe('9144000000000011MN');
    expect(fields.sellerTaxId).toBe('9131000000000011MK');
  });

  it('坐标是 NaN 时不污染分界（一个 NaN 就能把整页判成「全在右栏」）', () => {
    const tokens = [
      tok('名称：', 32.67, 103.52, 27),
      tok('某某测试甲有限公司', 56.69, 103.52, 126),
      tok('统一社会信用代码/纳税人识别号：', 32.51, 133.28, 124.19),
      { text: '9131000000000011MK', x: Number.NaN, y: 133.28, width: 129.6, height: 9 },
      tok('统一社会信用代码/纳税人识别号：', 317.39, 133.28, 124.19),
      tok('9144000000000011MN', 437.95, 133.28, 129.6),
    ];
    const { fields } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    // 分界推不出来 → 退回「页宽右半」，左栏的锚点仍判购买方
    expect(fields.buyerName).toBe('某某测试甲有限公司');
    expect(fields.sellerName).toBeUndefined();
  });

  it('位置反了 + 名称税号不同栏同时成立时，只报一条（根因优先）', () => {
    const tokens = [
      tok('销货方名称', 32.67, 103.52, 45),
      tok('甲公司', 80, 103.52, 36),
      tok('购货方名称', 317.55, 103.52, 45),
      tok('乙公司', 365, 103.52, 36),
      tok('统一社会信用代码/纳税人识别号：', 317.39, 133.28, 124.19),
      tok('9144000000000011MN', 437.95, 133.28, 129.6),
    ];
    const { issues } = extractInvoiceFields([buildPageText(0, PAGE_W, PAGE_H, tokens)]);
    expect(issues.filter((i) => i.code === 'party-suspect')).toHaveLength(1);
  });
});

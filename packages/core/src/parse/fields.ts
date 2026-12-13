/**
 * 从文字层抽字段。
 *
 * 全部走「锚点文字 + 相对位置」，不依赖任何绝对坐标。规则来自对真实数电票的实测
 * （见 docs/解析规则参考.md），而不是猜测。
 *
 * 已知版式（595.28 × 396.85 pt，数电票横版）：
 *
 *   y≈39   [QR]                        电子发票（普通发票）
 *   y≈39                               发票号码：12345678901234567890
 *   y≈57                               开票日期：2026年06月19日
 *   y≈103  名称：<购买方>                     名称：<销售方>
 *   y≈133  统一社会信用代码/纳税人识别号：<...>      统一社会信用代码/纳税人识别号：<...>
 *   y≈268  合计  ¥52.58  ¥3.00
 *   y≈286  价税合计（大写）伍拾伍圆伍角捌分（小写）¥55.58
 *
 * 注意：购销方是**左右分栏**，两栏的「名称：」在同一视觉行上。
 * 按国家票面标准，购买方在左/上，销售方在右/下，因此阅读顺序里第 1 个是购买方。
 */

import type { Issue, Invoice, InvoiceKind } from '../model/invoice';
import { makeIssue } from '../model/invoice';
import type { Cents } from '../model/money';
import { capitalToCents, findAmounts, hasCurrencySymbol } from '../model/money';
import type { PageText, TextLine } from '../text/lines';
import type { LabelHit } from '../text/anchors';
import { findLabelTokens, inlineValue, matchAllSquashed, normalizeLabel, squash } from '../text/anchors';

export interface InvoiceExtraction {
  fields: Partial<Invoice>;
  /** 每个字段的置信度覆盖（默认取来源置信度） */
  confidence: Partial<Record<keyof Invoice, number>>;
  /** 每个字段用到的锚点文字，便于 UI 展示「这个值是从哪取的」 */
  anchors: Record<string, string>;
  issues: Issue[];
}

const CONF = {
  strong: 0.9, // 锚点明确命中
  medium: 0.75, // 正则全文匹配
  weak: 0.55, // 兜底推断
};

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function collectLabelHits(pages: readonly PageText[], labels: readonly string[]): LabelHit[] {
  const out: LabelHit[] = [];
  for (const p of pages) out.push(...findLabelTokens(p, labels));
  return out;
}

/** 归一化日期：支持 2026年06月19日 / 2026-06-19 / 2026/06/19 / 20260619 */
export function normalizeDate(raw: string): string | undefined {
  const s = squash(raw);
  let m = /(\d{4})[年\-/.](\d{1,2})[月\-/.](\d{1,2})/.exec(s);
  if (!m) m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (!m) return undefined;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!(y >= 1990 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return undefined;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** 从一段文本里取「看起来像发票号码」的数字串 */
function pickInvoiceNo(raw: string): string | undefined {
  const s = squash(raw);
  const m20 = /\d{20}/.exec(s);
  if (m20) return m20[0];
  const m8 = /\b(\d{8})\b/.exec(s);
  if (m8) return m8[1];
  const any = /\d{8,25}/.exec(s);
  return any?.[0];
}

/** 从可能带 ¥ 前缀的文本里取金额 */
function pickAmount(raw: string): Cents | undefined {
  const amounts = findAmounts(raw);
  if (amounts.length > 0) return amounts[amounts.length - 1];
  // 没小数点的整数金额：只有带货币符号才认
  if (hasCurrencySymbol(raw)) {
    const m = /[¥￥]\s?(\d+(?:\.\d{1,2})?)/.exec(raw);
    if (m) {
      const parts = m[1]!.split('.');
      const whole = Number(parts[0]);
      const frac = Number((parts[1] ?? '').padEnd(2, '0') || '0');
      if (Number.isFinite(whole)) return whole * 100 + frac;
    }
  }
  return undefined;
}

/** 在右侧值里再切一层：返回第一个非空 token 文本 */
// ---------------------------------------------------------------------------
// 票种识别
// ---------------------------------------------------------------------------

interface KindRule {
  kind: InvoiceKind;
  /** 命中就判定为该票种；顺序即优先级 */
  re: RegExp;
}

// 顺序很重要：先窄后宽。「通行费」这类特定业务标签不能覆盖票种本身。
const KIND_RULES: readonly KindRule[] = [
  { kind: 'train', re: /铁路电子客票|中国铁路|铁路旅客运输/ },
  { kind: 'air', re: /航空运输电子客票行程单|电子客票行程单/ },
  { kind: 'nontax', re: /非税收入|财政票据/ },
  { kind: 'medical', re: /医疗(?:收费|门诊|住院)|医院.*票据/ },
  { kind: 'vehicle-tax', re: /车船税/ },
  { kind: 'taxi', re: /出租车|出租汽车/ },
  { kind: 'ride', re: /网约车|网络预约出租汽车|滴滴/ },
  { kind: 'toll', re: /通行费/ },
  { kind: 'vat-special', re: /(?:电子发票|增值税电子)?[（(]?增值税?专用发票[）)]?|专用发票/ },
  { kind: 'vat-general', re: /电子发票[（(]普通发票[）)]|增值税(?:电子)?普通发票|普通发票|电子普通发票/ },
];

/** 特定业务标签（票种之外的业务分类） */
const BUSINESS_TAGS = ['成品油', '通行费', '旅客运输服务', '货物运输服务', '建筑服务', '不动产经营租赁', '医疗服务', '旅游服务', '不动产销售'] as const;

function detectKind(text: string): { kind: InvoiceKind; evidence?: string } {
  const s = squash(text);
  for (const rule of KIND_RULES) {
    const m = rule.re.exec(s);
    if (m) return { kind: rule.kind, evidence: m[0] };
  }
  return { kind: 'unknown' };
}

function detectBusinessTag(text: string): string | undefined {
  const s = squash(text);
  return BUSINESS_TAGS.find((t) => s.includes(t));
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

const PARTY_NAME_GENERIC = ['名称：', '名称:', '名 称：'] as const;
/**
 * 老版专票 / 部分地区版式会把归属写进标签本身（「销货方名称」「购货方名称」）。
 *
 * 必须单独认：这种票上**销货方常在前、购货方在后**（实测红字专票如此），
 * 继续按数电票「第 1 个名称 = 购买方」的顺序猜，会把买卖双方整个对调。
 */
const PARTY_NAME_EXPLICIT = [
  '购货方名称',
  '购买方名称',
  '销货方名称',
  '销售方名称',
  '购方名称',
  '销方名称',
] as const;
const SELLER_BUYER_LABELS = [...PARTY_NAME_EXPLICIT, ...PARTY_NAME_GENERIC] as const;

const TAX_ID_GENERIC = [
  '统一社会信用代码/纳税人识别号：',
  '统一社会信用代码/纳税人识别号:',
  '纳税人识别号：',
  '纳税人识别号:',
  '统一社会信用代码：',
] as const;
const TAX_ID_EXPLICIT = [
  '购货方纳税人识别号',
  '购买方纳税人识别号',
  '销货方纳税人识别号',
  '销售方纳税人识别号',
  '购方纳税人识别号',
  '销方纳税人识别号',
] as const;
const TAX_ID_LABELS = [...TAX_ID_EXPLICIT, ...TAX_ID_GENERIC] as const;
const COLUMN_STOP = [...SELLER_BUYER_LABELS, ...TAX_ID_LABELS, '统一社会信用代码', '纳税人识别号'] as const;

/** 标签本身是否已经写明归属（「销货方…」= 销售方） */
function partyOf(label: string): 'buyer' | 'seller' | undefined {
  if (label.includes('销')) return 'seller';
  if (label.includes('购') || label.includes('买')) return 'buyer';
  return undefined;
}

/** 购销方的四个字段 —— 交叉校验只在这四个之间做 */
type PartyField = 'buyerName' | 'sellerName' | 'buyerTaxId' | 'sellerTaxId';
const PARTY_FIELDS: readonly PartyField[] = ['buyerName', 'sellerName', 'buyerTaxId', 'sellerTaxId'];

/** 字段属于名称行还是税号行 —— 兜底分界要按组取，不能串 */
function kindOf(field: PartyField): PartyKind {
  return field === 'buyerTaxId' || field === 'sellerTaxId' ? 'tax' : 'name';
}

/**
 * 购销方两栏的**分界线**（x，pt）。
 *
 * 国家票面标准是左右分栏：购买方在左、销售方在右。以前判左右只靠「页宽的一半」，
 * 那是个**跟版式无关的常数** —— 实测数电票左栏从 32.67pt 起、右栏从 317.55pt 起，
 * 页宽 595.28 的一半是 297.6，右栏起点离它还有 20pt；换个纸型或边距就全错。
 *
 * 这里改成**由锚点自己推**：同一视觉行上两个同类锚点的中点，就是这一行的分界。
 * 分界跟着表头走，版式变了它跟着变；某一行的分界还能给**缺了一栏**的行兜底
 * （名称只认出一个时，用税号那一行的分界判它属于哪一栏）。
 */
interface PartyColumns {
  /** 行 → 分界 x（该行有**两个及以上同类**锚点时才推得出来） */
  rows: Map<TextLine, number>;
  /** 页 → 兜底分界 x（该页**名称行**推出来的） */
  namePages: Map<number, number>;
  /** 页 → 兜底分界 x（该页**税号行**推出来的） */
  taxPages: Map<number, number>;
}

/** 锚点属于哪一组：名称行与税号行各自成栏，兜底分界不能互相乱用 */
type PartyKind = 'name' | 'tax';

function partyColumns(
  nameHits: readonly LabelHit[],
  taxHits: readonly LabelHit[],
): PartyColumns {
  const rows = new Map<TextLine, number>();
  const namePages = new Map<number, number>();
  const taxPages = new Map<number, number>();

  /**
   * ⚠️ 同一行必须有**两个同类**锚点（两个「名称：」，或两个税号标签）才算一条左右分栏。
   *
   * 竖版 / 单栏票的每一行是「销货方名称：xxx　纳税人识别号：xxx」——
   * 名称与税号挤在同一行，那不是两栏，是「标签 + 值」。把它当两栏会推出一条
   * 穿过行中间的分界，于是每行都被判成「标签在左、值在右」，凭空冒出
   * 「购销方读串了」。所以 name 与 tax **分开算**，绝不混在一行里取中点。
   */
  const scan = (group: readonly LabelHit[], pages: Map<number, number>): void => {
    const byLine = new Map<TextLine, LabelHit[]>();
    for (const hit of group) {
      if (!hit.line || !hit.page) continue;
      const list = byLine.get(hit.line) ?? [];
      list.push(hit);
      byLine.set(hit.line, list);
    }

    for (const [line, list] of byLine) {
      if (list.length < 2) continue;
      // 坐标可能是 NaN/Infinity（坏文字层、OCR 的异常框）——
      // 一个 NaN 就能把 Math.min 整条污染成 NaN，而 `x < NaN` 恒为 false，
      // 整页会被悄悄判成「全在右栏」。所以先滤掉非有限值。
      const xs = list.map((hit) => hit.token.x).filter((x) => Number.isFinite(x));
      if (xs.length < 2) continue;
      const min = Math.min(...xs);
      const max = Math.max(...xs);
      // 两个锚点同一个 x（上下堆叠）推不出左右，别硬造一条分界
      if (!(max > min)) continue;
      const split = (min + max) / 2;
      rows.set(line, split);
      const page = list[0]!.page!.index;
      if (!pages.has(page)) pages.set(page, split);
    }
  };

  scan(nameHits, namePages);
  scan(taxHits, taxPages);
  return { rows, namePages, taxPages };
}

/**
 * 锚点落在左栏还是右栏。
 *
 * 优先用**本行**的分界（同一行两个同类锚点推出来的，最可信）；
 * 本行只有它自己时，用同页别的购销方行推出来的分界（缺一栏的典型情形）。
 * 都没有 → `undefined`，调用方退回旧办法（页宽一半 / 阅读顺序），不要硬判。
 */
function sideAt(
  hit: LabelHit,
  columns: PartyColumns,
  kind: PartyKind,
): 'left' | 'right' | undefined {
  // 锚点自己坏了就别判：`NaN < split` 恒为 false，会把它悄悄算成「右栏」
  if (!Number.isFinite(hit.token.x)) return undefined;

  const same = kind === 'name' ? columns.namePages : columns.taxPages;
  const other = kind === 'name' ? columns.taxPages : columns.namePages;
  const page = hit.page?.index;
  const split =
    (hit.line ? columns.rows.get(hit.line) : undefined) ??
    // 同类的兜底优先（名称分界与税号分界可能差很远），其次才借另一类 ——
    // 「名称只认出一个」时正是靠税号那一行的分界，这条不能丢
    (page !== undefined ? (same.get(page) ?? other.get(page)) : undefined);
  if (split === undefined || !Number.isFinite(split)) return undefined;
  return hit.token.x < split ? 'left' : 'right';
}

/**
 * 竖版 / 单栏票：名称与税号各自成行，页面上推不出左右分界。
 *
 * 这时「第 1 个税号 = 购买方」只在「购买方在上」时成立；老版竖版票常常是
 * **销货方在上**，按顺序套会把两个税号整个对调 —— 而金额、号码都对得上，
 * 这种错不会有任何提示，只有对着票面看才发现。
 *
 * 名称带显式归属（销货方名称 / 购货方名称）时，按**行的先后**配对：
 * 第 k 个名称行 ↔ 第 k 个税号行。数量对不上、同一方出现两次，就不猜。
 */
function pairVerticalTaxes(
  taxHits: readonly LabelHit[],
  explicitNameHits: readonly LabelHit[],
  columns: PartyColumns,
): Partial<Record<'buyerTaxId' | 'sellerTaxId', LabelHit>> | undefined {
  if (taxHits.length < 2 || taxHits.length !== explicitNameHits.length) return undefined;
  // 有左右分界的不是竖版，走原来的顺序（左 = 购买方）
  if (taxHits.some((hit) => hit.line === undefined || columns.rows.has(hit.line))) return undefined;
  // 跨页比较 y 没有意义：名称与税号必须在同一页上才谈得上「第 k 行」
  const pageOf = taxHits[0]!.page?.index;
  if (pageOf === undefined) return undefined;
  if (taxHits.some((hit) => hit.page?.index !== pageOf)) return undefined;
  if (explicitNameHits.some((hit) => hit.page?.index !== pageOf)) return undefined;

  const byY = (a: LabelHit, b: LabelHit): number => a.token.y - b.token.y;
  const names = [...explicitNameHits].sort(byY);
  const taxes = [...taxHits].sort(byY);
  const out: Partial<Record<'buyerTaxId' | 'sellerTaxId', LabelHit>> = {};
  for (let i = 0; i < taxes.length; i++) {
    const party = partyOf(names[i]!.label);
    if (party === undefined) return undefined;
    const field = party === 'buyer' ? 'buyerTaxId' : 'sellerTaxId';
    if (out[field] !== undefined) return undefined;
    out[field] = taxes[i]!;
  }
  return out;
}

const SIDE_LABEL = { left: '左', right: '右' } as const;

/**
 * 两条**需要坐标**的购销方交叉校验。
 *
 * 另两条不依赖坐标的（同名、同税号）在 `validate/index.ts`；那两条只能看见
 * `Invoice`，看不见锚点坐标，所以做不到这两条。
 *
 * 两条都**只报不改**：按几何去交换字段是「拿没验证过的规则改数据」，风险大于收益；
 * 报出来让人对着原图看一眼，代价很低。
 */
function partyPositionIssues(
  chosen: Partial<Record<PartyField, LabelHit>>,
  columns: PartyColumns,
): Issue[] {
  const issues: Issue[] = [];

  // ① 标签与左右位置相反：票面写着「销货方」却印在左栏。
  //    文案只说**票面**，不说「字段已按标签取值」—— 这个 issue 会在合并层
  //    原样带进 invoice，而 XML/OFD 可能已经覆盖了字段，说字段怎么取的会自相矛盾。
  for (const field of PARTY_FIELDS) {
    const hit = chosen[field];
    if (!hit) continue;
    const declared = partyOf(hit.label);
    if (declared === undefined) continue;
    const side = sideAt(hit, columns, kindOf(field));
    if (side === undefined) continue;
    if (side === (declared === 'buyer' ? 'left' : 'right')) continue;
    issues.push(
      makeIssue(
        'party-suspect',
        'warn',
        `票面把${declared === 'buyer' ? '购买方' : '销售方'}印在了${SIDE_LABEL[side]}栏` +
          `（常规是${declared === 'buyer' ? '左' : '右'}栏），购销方可能标反了，请对着原图核对。`,
        field,
      ),
    );
    break; // 一条就够：两侧都反了是同一件事
  }

  // 位置反了是**根因**：再往下判「名称与税号不同栏」只会把同一处错误
  // 复述成两三条，把真正要看的那条淹掉。
  if (issues.length > 0) return issues;

  // ② 名称与税号不在同一栏：购销方读串了的典型症状。
  //    名称在左、税号在右（或反过来），说明其中一个被读到了隔壁栏。
  for (const [nameField, taxField, party] of [
    ['buyerName', 'buyerTaxId', '购买方'],
    ['sellerName', 'sellerTaxId', '销售方'],
  ] as const) {
    const nameHit = chosen[nameField];
    const taxHit = chosen[taxField];
    if (!nameHit || !taxHit) continue;
    const nameSide = sideAt(nameHit, columns, 'name');
    const taxSide = sideAt(taxHit, columns, 'tax');
    if (nameSide === undefined || taxSide === undefined || nameSide === taxSide) continue;
    issues.push(
      makeIssue(
        'party-suspect',
        'warn',
        `${party}的名称在${SIDE_LABEL[nameSide]}栏、税号在${SIDE_LABEL[taxSide]}栏，` +
          '购销方可能读串了，请核对。',
        nameField,
      ),
    );
  }

  return issues;
}

/**
 * 「对应蓝字发票号码」「对应信息表编号」不是**本票**的号码：
 * 红字票上两者都会出现，读错就会拿原蓝票的号码去查重。
 */
function isReferenceNumberLabel(hit: LabelHit): boolean {
  const line = hit.line;
  if (!line) return false;
  const own = line.tokens[hit.index];
  const prev = hit.index > 0 ? line.tokens[hit.index - 1] : undefined;
  const context = normalizeLabel(`${prev?.text ?? ''}${own?.text ?? ''}`);
  return /蓝字|信息表|原发票/.test(context);
}

/**
 * 「单位名称：」是开票方落款（老票底部），不是购销方栏。
 * 不过滤的话，一张没有购销方标签的票会把它当成购买方。
 */
function isFooterPartyLabel(hit: LabelHit): boolean {
  const line = hit.line;
  if (!line) return false;
  const own = line.tokens[hit.index];
  const prev = hit.index > 0 ? line.tokens[hit.index - 1] : undefined;
  const context = normalizeLabel(`${prev?.text ?? ''}${own?.text ?? ''}`);
  return /(?:单位|收款单位|开票单位)名称:/.test(context);
}

/** 从 pages 抽取票面字段。pages 按页序排列。 */
export function extractInvoiceFields(pages: readonly PageText[]): InvoiceExtraction {
  const fields: Partial<Invoice> = {};
  const confidence: Partial<Record<keyof Invoice, number>> = {};
  const anchors: Record<string, string> = {};
  const issues: Issue[] = [];

  if (pages.length === 0) {
    issues.push(makeIssue('no-text-layer', 'error', '文件里没有可解析的页面'));
    return { fields, confidence, anchors, issues };
  }

  const fullText = pages.map((p) => p.text).join('\n');

  // ---- 票种 ----
  const { kind, evidence } = detectKind(fullText);
  fields.kind = kind;
  if (evidence) anchors.kind = evidence;
  confidence.kind = evidence ? CONF.strong : CONF.weak;

  const tag = detectBusinessTag(fullText);
  if (tag) {
    fields.businessTag = tag;
    anchors.businessTag = tag;
    confidence.businessTag = CONF.strong;
  }

  // ---- 发票号码 ----
  // 老票/部分版式没有冒号（实测「发票号码 08876399」），所以标签列表里同时给
  // 带冒号与不带冒号的写法；「对应蓝字发票号码」要排除掉，那是原蓝票的号码。
  const noHit = collectLabelHits(pages, [
    '发票号码：',
    '发票号码:',
    '发 票 号 码：',
    '发票号码',
  ]).find((hit) => !isReferenceNumberLabel(hit));
  if (noHit) {
    const inline = inlineValue(noHit.token, noHit.label);
    const right = readRightOf(noHit);
    const no = pickInvoiceNo(inline !== '' ? inline : (right ?? ''));
    if (no) {
      fields.invoiceNo = no;
      anchors.invoiceNo = `${noHit.token.text}${no}`;
      confidence.invoiceNo = CONF.strong;
    }
  }
  if (fields.invoiceNo === undefined && kind !== 'unknown') {
    // 兜底：全文里的 20 位数字（数电票号码）。
    //
    // 必须要求票种已识别：老票的**校验码**也是 20 位，且常常是一个完整 token。
    // 标签文字一旦因字体没有 ToUnicode 而变成乱码，这里就会把校验码当号码
    // （实测 2021 年北京电子专票：校验码 12240885121471127033 被误认成发票号码）。
    // 票种都认不出来时，宁可留空让人工复核，也不要写一个错的号码。
    const m = /\d{20}/.exec(squash(fullText));
    if (m) {
      fields.invoiceNo = m[0];
      anchors.invoiceNo = '（全文 20 位数字兜底）';
      confidence.invoiceNo = CONF.weak;
    }
  }

  // ---- 发票代码（老票）----
  const codeHit = collectLabelHits(pages, ['发票代码：', '发票代码:', '发票代码']).find(
    (hit) => !isReferenceNumberLabel(hit),
  );
  if (codeHit) {
    const v = squash(inlineValue(codeHit.token, codeHit.label) + (readRightOf(codeHit) ?? ''));
    const m = /\d{10,12}/.exec(v);
    if (m) {
      fields.invoiceCode = m[0];
      anchors.invoiceCode = codeHit.token.text;
      confidence.invoiceCode = CONF.strong;
    }
  }

  // ---- 开票日期 ----
  const dateHit = collectLabelHits(pages, [
    '开票日期：',
    '开票日期:',
    '开具日期：',
    '开票日期',
    '开具日期',
  ])[0];
  if (dateHit) {
    const raw = inlineValue(dateHit.token, dateHit.label) + (readRightOf(dateHit) ?? '');
    const d = normalizeDate(raw);
    if (d) {
      fields.issueDate = d;
      anchors.issueDate = `${dateHit.token.text}${squash(raw)}`;
      confidence.issueDate = CONF.strong;
    }
  }
  if (fields.issueDate === undefined) {
    const m = /(\d{4}年\d{1,2}月\d{1,2}日)/.exec(squash(fullText));
    if (m) {
      const d = normalizeDate(m[1]!);
      if (d) {
        fields.issueDate = d;
        anchors.issueDate = '（全文日期兜底）';
        confidence.issueDate = CONF.medium;
      }
    }
  }

  // ---- 购销方（左右分栏：第 1 个名称 = 购买方，第 2 个 = 销售方）----
  // ⚠️ 这里必须写成 if/else-if 两条互斥分支：曾经是「if (>=1)」+「else if (===1)」，
  // 结果只有一个「名称：」时两个分支都会跑，购买方和销售方被塞成同一个名字。
  const nameHits = collectLabelHits(pages, SELLER_BUYER_LABELS);
  // 税号锚点要**先**收齐：它是「名称只认出一个」时唯一还能用的左右依据（见 sideAt）
  const taxHits = collectLabelHits(pages, TAX_ID_LABELS);
  // 底部的「单位名称：」是开票方落款，不属于购销方两栏 —— 它若和税号凑成一行，
  // 会推出一条根本不对的分界，把后面所有「缺一栏」的判定带偏
  const columns = partyColumns(
    nameHits.filter((hit) => !isFooterPartyLabel(hit)),
    taxHits,
  );
  /** 四个字段分别是哪个锚点给的 —— 需要坐标的两条交叉校验要用它的位置 */
  const chosen: Partial<Record<PartyField, LabelHit>> = {};

  const explicitNameHits = nameHits.filter((hit) => partyOf(hit.label) !== undefined);
  if (explicitNameHits.length > 0) {
    // 标签已经写明归属（销货方/购货方），不再按版式顺序猜 —— 老版红字专票
    // 恰恰是销货方在前、购货方在后，按顺序套会把买卖双方对调。
    for (const hit of explicitNameHits) {
      const party = partyOf(hit.label)!;
      const field = party === 'buyer' ? 'buyerName' : 'sellerName';
      if (fields[field] !== undefined) continue;
      const v = readPartyValue(hit);
      if (!v) continue;
      fields[field] = v;
      anchors[field] = hit.token.text;
      confidence[field] = CONF.strong;
      chosen[field] = hit;
    }
  } else {
    const genericNameHits = nameHits.filter((hit) => !isFooterPartyLabel(hit));
    if (genericNameHits.length >= 2) {
      const first = genericNameHits[0]!;
      const buyer = readPartyValue(first);
      if (buyer) {
        fields.buyerName = buyer;
        anchors.buyerName = first.token.text;
        confidence.buyerName = CONF.strong;
        chosen.buyerName = first;
      }
      const second = genericNameHits[1]!;
      const seller = readPartyValue(second);
      if (seller) {
        fields.sellerName = seller;
        anchors.sellerName = second.token.text;
        confidence.sellerName = CONF.strong;
        chosen.sellerName = second;
      }
    } else if (genericNameHits.length === 1) {
      /**
       * 只有一个「名称：」，归属要推断。三条依据，按可靠性排序：
       *   ① **购销方两栏的分界**（本行没有就看同页税号那一行）—— 坐标是票面自己给的；
       *   ② 全文前 400 字里有没有「销售方」字样；
       *   ③ 页宽右半。
       *
       * ① 必须排在 ② 前面：数电票右栏表头**永远**印着「销售方」，
       * 所以 ② 在数电票上恒为真 —— 早先把它排第一，于是「只认出一个名称」的
       * 数电票一律被判成销售方，购买方永远是空的。
       */
      const only = genericNameHits[0]!;
      const v = readPartyValue(only);
      const side = sideAt(only, columns, 'name');
      const byText = /销售方/.test(squash(fullText.slice(0, 400)));
      const byPosition =
        only.page !== undefined && only.token.x + only.token.width / 2 > only.page.width / 2;
      const isSeller = side !== undefined ? side === 'right' : byText || byPosition;
      const how =
        side !== undefined
          ? '购销方两栏分界'
          : byText
            ? '「销售方」字样'
            : '右半栏位置';
      if (v) {
        const field = isSeller ? 'sellerName' : 'buyerName';
        fields[field] = v;
        anchors[field] = `${only.token.text}（单栏，按${how}判定）`;
        confidence[field] = CONF.medium;
        chosen[field] = only;
      }
      issues.push(
        makeIssue(
          'low-confidence',
          'info',
          '票面只有一个「名称」锚点，购销方归属按上下文推断，请人工确认。',
          isSeller ? 'sellerName' : 'buyerName',
        ),
      );
    }
  }

  // ---- 纳税人识别号 ----
  const explicitTaxHits = taxHits.filter((hit) => partyOf(hit.label) !== undefined);
  if (explicitTaxHits.length > 0) {
    for (const hit of explicitTaxHits) {
      const party = partyOf(hit.label)!;
      const field = party === 'buyer' ? 'buyerTaxId' : 'sellerTaxId';
      if (fields[field] !== undefined) continue;
      const v = readPartyValue(hit);
      if (!v) continue;
      fields[field] = v;
      anchors[field] = hit.token.text;
      confidence[field] = CONF.strong;
      chosen[field] = hit;
    }
  } else {
    const paired = pairVerticalTaxes(taxHits, explicitNameHits, columns);
    if (paired) {
      // 竖版：税号跟着**它自己那一行的名称**走，不按阅读顺序猜
      for (const field of ['buyerTaxId', 'sellerTaxId'] as const) {
        const hit = paired[field];
        if (!hit) continue;
        const v = readPartyValue(hit);
        if (!v) continue;
        fields[field] = v;
        anchors[field] = hit.token.text;
        confidence[field] = CONF.strong;
        chosen[field] = hit;
      }
    } else {
      if (taxHits.length >= 1) {
        const v = readPartyValue(taxHits[0]!);
        if (v) {
          fields.buyerTaxId = v;
          anchors.buyerTaxId = taxHits[0]!.token.text;
          confidence.buyerTaxId = CONF.strong;
          chosen.buyerTaxId = taxHits[0]!;
        }
      }
      if (taxHits.length >= 2) {
        const v = readPartyValue(taxHits[1]!);
        if (v) {
          fields.sellerTaxId = v;
          anchors.sellerTaxId = taxHits[1]!.token.text;
          confidence.sellerTaxId = CONF.strong;
          chosen.sellerTaxId = taxHits[1]!;
        }
      }
    }
  }
  // 需要坐标的两条交叉校验：只在**已经取到值**之后才判，用的是上面记下的锚点位置
  issues.push(...partyPositionIssues(chosen, columns));

  if (fields.sellerTaxId === undefined && fields.invoiceNo === undefined) {
    // 兜底：全文里的 18 位统一社会信用代码（2 个 → 购买方、销售方）
    const all = matchAllSquashed(pages[0]!, /[0-9A-HJ-NPQRTUWXY]{18}/g);
    const uniq = [...new Set(all.map((m) => m[0]))];
    if (uniq.length >= 1) {
      fields.buyerTaxId ??= uniq[0];
      confidence.buyerTaxId = CONF.weak;
    }
    if (uniq.length >= 2) {
      fields.sellerTaxId ??= uniq[1];
      confidence.sellerTaxId = CONF.weak;
    }
  }

  // ---- 合计（不含税金额 / 税额）----
  //
  // 老票常把「合计」与两个数分成两行：上行只有「合计」，下一行才是
  // `¥-353.10 ¥-45.90`（实测 2020 年国美/五星电器的红字普票）。
  // 只读本行会得到 0 个数，于是 amount/tax 全空 —— 汇总时这张票只剩 total。
  let sumLine: TextLine | undefined;
  let sumAmounts: Cents[] = [];
  let sumAnchor: string | undefined;
  for (const p of pages) {
    const index = p.lines.findIndex((l) => /合计/.test(l.text) && !/价税合计/.test(l.text));
    if (index < 0) continue;
    const line = p.lines[index]!;
    const same = findAmounts(line.text);
    if (same.length >= 2) {
      sumLine = line;
      sumAmounts = same;
      sumAnchor = line.text;
      break;
    }
    const next = p.lines[index + 1];
    if (next) {
      const below = findAmounts(next.text);
      if (below.length >= 2) {
        sumLine = next;
        sumAmounts = below;
        sumAnchor = line.text + next.text;
        break;
      }
    }
    // 本行只有一个数（老版专票偶见）：先记下，继续找更完整的
    if (same.length === 1 && sumLine === undefined) {
      sumLine = line;
      sumAmounts = same;
      sumAnchor = line.text;
    }
  }
  if (sumLine) {
    if (sumAmounts.length >= 2) {
      fields.amount = sumAmounts[0];
      fields.tax = sumAmounts[1];
      anchors.amount = sumAnchor ?? sumLine.text;
      anchors.tax = sumAnchor ?? sumLine.text;
      confidence.amount = CONF.strong;
      confidence.tax = CONF.strong;
    } else if (sumAmounts.length === 1) {
      fields.amount = sumAmounts[0];
      anchors.amount = sumAnchor ?? sumLine.text;
      confidence.amount = CONF.medium;
    }
  }

  // ---- 价税合计（小写 + 大写）----
  //
  // 老票常见「价税合计」单独一行、真正的值在**下一行**（实测红字专票：
  // 一行只有「价税合计」，下一行才是「（大写）负…（小写）￥-8260.30」）。
  // 所以不能只拿第一个含「价税合计」的行去匹配，要把「本行」与「本行 + 下一行」
  // 都当候选。
  const totalCandidates: string[] = [];
  for (const page of pages) {
    page.lines.forEach((line, i) => {
      if (!/价税合计/.test(line.text)) return;
      totalCandidates.push(line.text);
      const next = page.lines[i + 1];
      if (next) totalCandidates.push(line.text + next.text);
    });
  }

  for (const text of totalCandidates) {
    if (fields.total !== undefined && fields.totalInWords !== undefined) break;
    const s = squash(text);

    if (fields.totalInWords === undefined) {
      // 方向标记（负/負/（负））一并捕获：红冲票的大写会写「负捌仟…」，
      // 丢掉这个字，`wordsSayNegative()` 就看不到方向，整张票会按正数入账。
      const m = /价税合计[（(]?大写[）)]?([（(]?(?:[负負](?:数|數)?)?[)）]?[零壹贰叁肆伍陆柒捌玖拾佰仟万亿圆元角分整正〇]+)/.exec(s);
      if (m) {
        fields.totalInWords = m[1];
        anchors.totalInWords = text;
        confidence.totalInWords = CONF.strong;
        const cents = capitalToCents(m[1]!);
        if (cents !== undefined) {
          fields.total = cents;
          anchors.total = `${text}（大写换算）`;
          confidence.total = CONF.strong;
        }
      }
    }

    if (fields.total === undefined) {
      const minor =
        /[（(]小写[）)][¥￥]?([-－−]?[\d,]+\.\d{2})/.exec(s) ??
        /[¥￥]([-－−]?[\d,]+\.\d{2})/.exec(s);
      if (minor) {
        const cents = pickAmount(minor[1]!);
        if (cents !== undefined) {
          fields.total = cents;
          anchors.total = text;
          confidence.total = CONF.strong;
        }
      }
    }
  }

  // 标签文字本身可能是乱码（字体没有 ToUnicode），但**值**仍可读：
  // 实测 2021 年北京电子专票，「价税合计（大写）」这几个字全是控制字符，
  // 下一行「（负数）贰仟陆佰陆拾圆整」却完全正常。只认标签会让这张红票
  // 既没有 total 也不判红冲，汇总里直接消失。
  // 兜底只在完全没有价税合计结果时启用，并且要求行内带「负」—— 蓝票不走这里，
  // 避免把任意一行大写金额误当合计。
  if (fields.total === undefined) {
    for (const page of pages) {
      for (const line of page.lines) {
        const s = squash(line.text);
        const m = /[（(]?负(?:数)?[)）]?([零壹贰叁肆伍陆柒捌玖拾佰仟万亿圆元角分整正〇]+[圆元][零壹贰叁肆伍陆柒捌玖拾佰仟万亿圆元角分整正〇]*)/.exec(
          s,
        );
        if (!m) continue;
        const words = `负${m[1]}`;
        const cents = capitalToCents(words);
        if (cents === undefined) continue;
        fields.totalInWords = words;
        fields.total = cents;
        anchors.totalInWords = line.text;
        anchors.total = `${line.text}（无价税合计标签，按带「负」的大写金额兜底）`;
        confidence.totalInWords = CONF.medium;
        confidence.total = CONF.medium;
        break;
      }
      if (fields.total !== undefined) break;
    }
  }

  if (fields.total === undefined && fields.amount !== undefined && fields.tax !== undefined) {
    // 没有可用的价税合计行：用 合计 的两个数相加
    fields.total = fields.amount + fields.tax;
    anchors.total = '（不含税 + 税额 推算）';
    confidence.total = CONF.medium;
  }

  // ---- 校验码（老票 20 位，通常分 4 段）----
  const checkHit = collectLabelHits(pages, ['校验码：', '校验码:'])[0];
  if (checkHit) {
    const v = squash(inlineValue(checkHit.token, checkHit.label) + (readRightOf(checkHit) ?? ''));
    const m = /\d[\d\s]{15,30}/.exec(v);
    if (m) {
      fields.checkCode = squash(m[0]);
      anchors.checkCode = checkHit.token.text;
      confidence.checkCode = CONF.strong;
    }
  }

  // ---- 开票人 ----
  // 开票人不是发票要素（不进 Invoice 模型），但留个锚点便于 UI 展示与排查。
  const drawerHit = collectLabelHits(pages, ['开票人：', '开票人:'])[0];
  if (drawerHit) {
    const v = (inlineValue(drawerHit.token, drawerHit.label) + (readRightOf(drawerHit) ?? '')).trim();
    if (v !== '') anchors.drawer = `${drawerHit.token.text}${v}`;
  }

  // ---- 红冲 / 作废（票面写着「红字」「红冲」的情况）----
  // 只认票面明说的这一类：金额为负的那一条留到 `parse/index.ts` 合并完之后统一判，
  // 因为 XML/OFD 附件里的金额可能比文字层更准，先判会把结论钉死。
  if (/红字|红冲/.test(squash(fullText))) {
    fields.isRed = true;
    confidence.isRed = CONF.medium;
    anchors.isRed = '票面「红字/红冲」字样';
    issues.push(
      makeIssue('red-invoice', 'info', '票面标注「红字/红冲」，按红冲（负数）发票处理。', 'total'),
    );
  }

  return { fields, confidence, anchors, issues };
}

/**
 * 读锚点右侧的值；带「遇到下一栏就停」的保护。
 *
 * 封顶按**字符数**而不是 token 数：文本层里「某某测试销售…」通常是一个 token，
 * 而 OCR 会把它切成一个个单字 —— 按 token 数封顶（原来 6 个）会把名字截成 6 个字。
 */
const VALUE_MAX_CHARS = 48;
const VALUE_MAX_TOKENS = 24;

function readRightOf(hit: LabelHit): string | undefined {
  const located = hit.line ? { line: hit.line, index: hit.index } : undefined;
  if (!located) return undefined;

  // 空档判定随字号走：文字层 9pt 字 → 13pt 空档就算换栏；
  // OCR（1800px 图、25px 字）→ 37px 空档。见 fields.ts 顶部「购销方是左右分栏」说明。
  const heights = located.line.tokens
    .map((t) => t.height)
    .filter((h) => Number.isFinite(h) && h > 0)
    .sort((a, b) => a - b);
  const medianH = heights.length > 0 ? heights[Math.floor(heights.length / 2)]! : 0;
  const gapLimit = Math.max(6, medianH * 1.5);

  const out: string[] = [];
  let chars = 0;
  let prevRight: number | undefined;
  for (let i = located.index + 1; i < located.line.tokens.length; i++) {
    if (out.length >= VALUE_MAX_TOKENS || chars >= VALUE_MAX_CHARS) break;
    const t = located.line.tokens[i]!;
    const norm = squash(t.text);
    if (COLUMN_STOP.some((l) => norm.startsWith(squash(l)))) break;
    // 已经拿到至少一个 token 后，遇到大空档就停 —— 否则会把隔壁那一栏的字吃进来
    // （实测：购买方名字后面跟了销售方栏的「销」）
    if (out.length > 0 && prevRight !== undefined && t.x - prevRight > gapLimit) break;
    out.push(t.text);
    prevRight = t.x + t.width;
    chars += norm.length;
  }
  return out.length > 0 ? out.join('') : undefined;
}

/** 购销方字段：锚点右侧、到下一栏之前的所有 token 拼起来（含锚点 token 里的内联值） */
function readPartyValue(hit: LabelHit): string | undefined {
  const inline = inlineValue(hit.token, hit.label);
  const right = readRightOf(hit) ?? '';
  const v = (inline + right).trim();
  return v === '' ? undefined : v;
}

/** 便于外壳展示：这个文件用了哪些取数方式 */
export function describeExtraction(x: InvoiceExtraction): string {
  const keys = Object.keys(x.anchors);
  if (keys.length === 0) return '未识别到任何字段';
  return keys.map((k) => `${k}←${x.anchors[k]}`).join('；');
}

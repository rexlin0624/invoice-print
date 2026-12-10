import { findDuplicates, invoiceTotal, isAutoDropLevel } from '@invoice-tool/core';
import { useMemo, useState } from 'react';

import { EmptyState } from '../components/EmptyState';
import { OcrNoticeBanner } from '../components/OcrNoticeBanner';
import { money } from '../lib/format';
import { useStore } from '../state/store';

/**
 * 查重页。
 *
 * 立场：**只给建议，不替用户删东西**。所有「跳过」都只是排版时的开关，
 * 原文件与列表项一直都在，随时可以「都保留」。
 *
 * 只有文件级与「代码 + 号码」级默认跳过。OCR 撞号（号码可能认错）和
 * 疑似重复（销售方 + 金额 + 日期相同但号码不同）都只提示 ——
 * 同名同价同日的两张票是完全可能真实存在的（比如同一家店的两笔同额消费）。
 */
export function Dedupe() {
  const { state, dispatch } = useStore();
  const skipped = useMemo(() => new Set(state.skipped), [state.skipped]);

  /** 用户手动改过「留哪张」的分组（group 的 keep 换成另一个 id） */
  const [chosen, setChosen] = useState<Record<number, string>>({});
  /** 非「确定重复」的分区默认折叠，避免首屏一次铺开四段 */
  const [showUncertain, setShowUncertain] = useState(false);

  const items = state.items;
  const byId = useMemo(() => new Map(items.map((it) => [it.id, it])), [items]);

  const result = useMemo(() => findDuplicates(items.map((it) => it.invoice)), [items]);

  /** 每个分组的成员（保留的排第一） */
  const groups = useMemo(
    () =>
      result.groups.map((group, index) => {
        const members = [group.keep, ...group.drop];
        const keep = chosen[index] ?? group.keep;
        const ordered = [keep, ...members.filter((id) => id !== keep)];
        const drop = ordered.slice(1);
        const dropTotal = drop.reduce(
          (sum, id) => sum + (byId.get(id) ? (invoiceTotal(byId.get(id)!.invoice) ?? 0) : 0),
          0,
        );
        return { index, level: group.level, reason: group.reason, ordered, drop, dropTotal };
      }),
    [result.groups, chosen, byId],
  );

  /** 出现在任何查重分组里的 id —— 剩下的就是「不重复」 */
  const duplicateIds = useMemo(() => {
    const set = new Set<string>();
    for (const group of result.groups) {
      set.add(group.keep);
      for (const id of group.drop) set.add(id);
    }
    return set;
  }, [result.groups]);

  const uniqueItems = useMemo(
    () => items.filter((it) => !duplicateIds.has(it.id)),
    [items, duplicateIds],
  );

  const certain = groups.filter((g) => isAutoDropLevel(g.level));
  const ocrCollisions = groups.filter((g) => g.level === 'ocr-invoice-no');
  const conflicts = groups.filter((g) => g.level === 'invoice-no-conflict');
  const redPairs = groups.filter((g) => g.level === 'red-counterpart');
  const suspected = groups.filter((g) => g.level === 'suspected');

  const skippedCount = skipped.size;
  const skippedTotal = useMemo(
    () =>
      items.reduce(
        (sum, it) => (skipped.has(it.id) ? sum + (invoiceTotal(it.invoice) ?? 0) : sum),
        0,
      ),
    [items, skipped],
  );
  const total = useMemo(
    () => items.reduce((sum, it) => sum + (invoiceTotal(it.invoice) ?? 0), 0),
    [items],
  );
  const uncertainCount = ocrCollisions.length + conflicts.length + redPairs.length + suspected.length;

  const applyGroup = (ids: string[], keepId: string): void => {
    dispatch({ type: 'skip/many', ids: ids.filter((id) => id !== keepId), skip: true });
    dispatch({ type: 'skip/many', ids: [keepId], skip: false });
  };

  const keepAll = (ids: string[]): void => {
    dispatch({ type: 'skip/many', ids, skip: false });
  };

  /**
   * 批量按钮作用于**全部已导入发票**（含不重复的）。
   *
   * 「全部保留」走 `dedupe/undo`：它同时把 `dedupeUndone` 置上，
   * 之后人工校正某张票不会再被自动去重重新跳过 —— 那正是「我都要打」的意思。
   */
  const allIds = useMemo(() => items.map((it) => it.id), [items]);
  const keepEveryItem = (): void => dispatch({ type: 'dedupe/undo' });
  const skipEveryItem = (): void => dispatch({ type: 'skip/many', ids: allIds, skip: true });
  const reimburseEveryItem = (): void => dispatch({ type: 'reimbursed', ids: allIds });

  if (items.length === 0) {
    return (
      <EmptyState
        dragOver={false}
        title="把发票拖进来，本机自动识别并查重"
        lead="先看有没有重复；需要排版打印或导出，再从「更多」进入。"
        links={[
          { label: '排版打印', view: 'merge' },
          { label: '导出 Excel', view: 'excel' },
          { label: '凑票', view: 'combine' },
        ]}
      />
    );
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>查重</h1>
          <p className="page-sub">
            三层判定：文件相同 → 发票代码 + 号码相同 → 疑似（同号但字段冲突 / OCR 撞号 / 销售方 + 金额 + 日期相同）。
            只有前两层且字段一致时才会默认跳过，其余只提示。另外会把「一正一负金额相同」的票标成红冲配对，两张都不跳过。
          </p>
        </div>
        <span className="spacer" />
        <div className="stat">
          <b>{items.length}</b>
          <span>张发票</span>
        </div>
        <div className="stat">
          <b>{money(total)}</b>
          <span>合计金额</span>
        </div>
        <div className="stat">
          <b>{skippedCount}</b>
          <span>张已跳过</span>
        </div>
        <div className="stat">
          <b>{money(skippedTotal)}</b>
          <span>不重复计入的金额</span>
        </div>
      </div>

      <OcrNoticeBanner />

      <div className="page-body">
        {groups.length === 0 && (
          <section className="card">
            <h2>没有发现重复</h2>
            <p className="muted">
              当前 {items.length} 张票两两之间没有相同的内容、发票代码 + 号码，也没有「同销售方 + 同金额 + 同日期」的疑似组合。
            </p>
          </section>
        )}

        {certain.length > 0 && (
          <section className="card">
            <h2>
              确定重复
              <span className="count">{certain.length} 组</span>
            </h2>
            <p className="muted">
              同一张票导入了两次，或者同一张票的 PDF 与 OFD 各导入了一次。
              老票按「发票代码 + 号码」判定，数电票按 20 位号码。默认只留一张。
            </p>
            {certain.map((group) => (
              <div className="dupe" key={group.index}>
                <div className="dupe-head">
                  <span className="chip chip-ticket">{group.reason}</span>
                  <span className="spacer" />
                  <span className="muted">跳过可省 {money(group.dropTotal)}</span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => applyGroup(group.ordered, group.ordered[0]!)}
                  >
                    按建议跳过
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => keepAll(group.ordered)}
                  >
                    都保留
                  </button>
                </div>
                <ul className="dupe-list">
                  {group.ordered.map((id, i) => {
                    const item = byId.get(id);
                    if (!item) return null;
                    const isSkipped = skipped.has(id);
                    return (
                      <li key={id} className={i === 0 ? 'dupe-keep' : ''}>
                        <label>
                          <input
                            type="radio"
                            name={`keep-${group.index}`}
                            checked={i === 0}
                            onChange={() =>
                              setChosen((prev) => ({ ...prev, [group.index]: id }))
                            }
                          />
                          <span className="dupe-name">{item.invoice.fileName}</span>
                        </label>
                        <span className="dupe-meta">
                          {item.invoice.sellerName ?? '未识别销售方'} ·{' '}
                          {money(invoiceTotal(item.invoice))} · {item.invoice.issueDate ?? '无日期'}
                        </span>
                        <span className="spacer" />
                        <span className={isSkipped ? 'chip' : 'chip chip-special'}>
                          {isSkipped ? '打印时跳过' : '会打印'}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </section>
        )}

        {uncertainCount > 0 && (
          <section className="card">
            <div className="dupe-head">
              <div>
                <h2>还有 {uncertainCount} 组待确认</h2>
                <p className="muted">
                  同号但字段对不上、OCR 撞号、疑似重复。默认都打印，确认后再决定。
                </p>
              </div>
              <span className="spacer" />
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setShowUncertain((open) => !open)}
              >
                {showUncertain ? '收起' : '展开查看'}
              </button>
            </div>
          </section>
        )}

        {showUncertain && (
          <>
        {conflicts.length > 0 && (
          <section className="card">
            <h2>
              同号但字段对不上
              <span className="count">{conflicts.length} 组</span>
            </h2>
            <p className="muted">
              发票代码 + 号码相同，但金额、销售方或开票日期不一致。可能是同一张票的某一份解析错了，
              也可能是有人拿真票的号码做了假票 —— <b>默认都打印</b>，请对照票面确认后再决定。
            </p>
            {conflicts.map((group) => (
              <div className="dupe" key={group.index}>
                <div className="dupe-head">
                  <span className="chip chip-ticket">{group.reason}</span>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => applyGroup(group.ordered, group.ordered[0]!)}
                  >
                    只留第一张
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => keepAll(group.ordered)}
                  >
                    都保留
                  </button>
                </div>
                <ul className="dupe-list">
                  {group.ordered.map((id) => {
                    const item = byId.get(id);
                    if (!item) return null;
                    return (
                      <li key={id}>
                        <label>
                          <input
                            type="radio"
                            name={`conflict-${group.index}`}
                            checked={(chosen[group.index] ?? group.ordered[0]) === id}
                            onChange={() => setChosen((prev) => ({ ...prev, [group.index]: id }))}
                          />
                          <span className="dupe-name">{item.invoice.fileName}</span>
                        </label>
                        <span className="dupe-meta">
                          {item.invoice.invoiceCode ? `${item.invoice.invoiceCode} / ` : ''}
                          {item.invoice.invoiceNo ?? '无号码'} · {money(invoiceTotal(item.invoice))} ·{' '}
                          {item.invoice.issueDate ?? '无日期'} · {item.invoice.sellerName ?? '未识别销售方'}
                        </span>
                        <span className="spacer" />
                        <span className={skipped.has(id) ? 'chip' : 'chip chip-special'}>
                          {skipped.has(id) ? '打印时跳过' : '会打印'}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </section>
        )}

        {redPairs.length > 0 && (
          <section className="card">
            <h2>
              红冲配对
              <span className="count">{redPairs.length} 组</span>
            </h2>
            <p className="muted">
              一正一负、金额相同、同销售方同日 —— 看起来是一张票和它的红冲票。
              <b>两张通常都要报</b>（相抵后才是净额），这里只提示关系，不会跳过任何一张。
            </p>
            {redPairs.map((group) => (
              <div className="dupe" key={group.index}>
                <div className="dupe-head">
                  <span className="chip chip-red">红冲配对</span>
                  <span className="spacer" />
                  <span className="muted">{group.reason}</span>
                </div>
                <ul className="dupe-list">
                  {group.ordered.map((id) => {
                    const item = byId.get(id);
                    if (!item) return null;
                    return (
                      <li key={id}>
                        <span className="dupe-name">{item.invoice.fileName}</span>
                        <span className="dupe-meta">
                          {money(invoiceTotal(item.invoice))} ·{' '}
                          {item.invoice.issueDate ?? '无日期'} ·{' '}
                          {item.invoice.sellerName ?? '未识别销售方'}
                        </span>
                        <span className="spacer" />
                        <span className="chip chip-special">会打印</span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </section>
        )}

        {ocrCollisions.length > 0 && (
          <section className="card">
            <h2>
              OCR 撞号
              <span className="count">{ocrCollisions.length} 组</span>
            </h2>
            <p className="muted">
              号码或代码来自 OCR，撞号可能只是把数字认错了。这里<b>默认都打印</b>，请对照票面核对后再决定。
            </p>
            {ocrCollisions.map((group) => (
              <div className="dupe" key={group.index}>
                <div className="dupe-head">
                  <span className="chip chip-ticket">{group.reason}</span>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => applyGroup(group.ordered, group.ordered[0]!)}
                  >
                    只留第一张
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => keepAll(group.ordered)}
                  >
                    都保留
                  </button>
                </div>
                <ul className="dupe-list">
                  {group.ordered.map((id) => {
                    const item = byId.get(id);
                    if (!item) return null;
                    return (
                      <li key={id}>
                        <label>
                          <input
                            type="radio"
                            name={`ocr-${group.index}`}
                            checked={(chosen[group.index] ?? group.ordered[0]) === id}
                            onChange={() => setChosen((prev) => ({ ...prev, [group.index]: id }))}
                          />
                          <span className="dupe-name">{item.invoice.fileName}</span>
                        </label>
                        <span className="dupe-meta">
                          {item.invoice.invoiceCode ? `${item.invoice.invoiceCode} / ` : ''}
                          {item.invoice.invoiceNo ?? '无号码'} · {money(invoiceTotal(item.invoice))} ·{' '}
                          {item.invoice.issueDate ?? '无日期'}
                        </span>
                        <span className="spacer" />
                        <span className={skipped.has(id) ? 'chip' : 'chip chip-special'}>
                          {skipped.has(id) ? '打印时跳过' : '会打印'}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </section>
        )}

        {suspected.length > 0 && (
          <section className="card">
            <h2>
              疑似重复
              <span className="count">{suspected.length} 组</span>
            </h2>
            <p className="muted">
              号码不同但销售方、金额、开票日期完全相同。可能真是两笔同额消费，也可能是同票不同号的老票换开 ——
              <b>默认都打印</b>，你看过票面再决定。
            </p>
            {suspected.map((group) => (
              <div className="dupe" key={group.index}>
                <div className="dupe-head">
                  <span className="chip chip-ticket">销售方 + 金额 + 日期相同</span>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => applyGroup(group.ordered, group.ordered[0]!)}
                  >
                    只留第一张
                  </button>
                </div>
                <ul className="dupe-list">
                  {group.ordered.map((id) => {
                    const item = byId.get(id);
                    if (!item) return null;
                    return (
                      <li key={id}>
                        <label>
                          <input
                            type="radio"
                            name={`susp-${group.index}`}
                            checked={(chosen[group.index] ?? group.ordered[0]) === id}
                            onChange={() => setChosen((prev) => ({ ...prev, [group.index]: id }))}
                          />
                          <span className="dupe-name">{item.invoice.fileName}</span>
                        </label>
                        <span className="dupe-meta">
                          {item.invoice.invoiceNo ?? '无号码'} · {money(invoiceTotal(item.invoice))} ·{' '}
                          {item.invoice.issueDate ?? '无日期'}
                        </span>
                        <span className="spacer" />
                        <span className={skipped.has(id) ? 'chip' : 'chip chip-special'}>
                          {skipped.has(id) ? '打印时跳过' : '会打印'}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </section>
        )}
          </>
        )}

        {uniqueItems.length > 0 && (
          <section className="card">
            <h2>
              不重复
              <span className="count">{uniqueItems.length} 张</span>
            </h2>
            <p className="muted">
              这些票没有出现在任何重复分组里，会全部打印。此处只做展示，不提供操作按钮。
            </p>
            <ul className="dupe-list">
              {uniqueItems.map((item) => (
                <li key={item.id}>
                  <span className="dupe-name">{item.invoice.fileName}</span>
                  <span className="dupe-meta">
                    {item.invoice.sellerName ?? '未识别销售方'} ·{' '}
                    {money(invoiceTotal(item.invoice))} · {item.invoice.issueDate ?? '无日期'}
                  </span>
                  <span className="spacer" />
                  <span className={skipped.has(item.id) ? 'chip' : 'chip chip-special'}>
                    {skipped.has(item.id) ? '打印时跳过' : '会打印'}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      <div className="page-foot">
        <button type="button" className="btn" onClick={keepEveryItem} disabled={items.length === 0}>
          全部保留
        </button>
        <button type="button" className="btn" onClick={skipEveryItem} disabled={items.length === 0}>
          全部跳过
        </button>
        <button
          type="button"
          className="btn"
          onClick={reimburseEveryItem}
          disabled={items.length === 0}
        >
          全部标记已报销
        </button>
        <span className="spacer" />
        <span className="muted">批量作用于全部 {items.length} 张。跳过只是不打印，文件与列表项都还在。</span>
      </div>
    </div>
  );
}

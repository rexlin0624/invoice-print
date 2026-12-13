import type { CorrectPatch } from '@invoice-tool/core';
import type { LibraryRecord } from '../lib/library';
import {
  clearLibrary,
  readBytes,
  removeFromLibrary,
  setMark,
  statsOf,
  updateInvoiceFields,
} from '../lib/library';
import { saveBytes, saveText } from '../lib/save';
import {
  backupFileName,
  backupJson,
  missingFrom,
  parseBackup,
  pushBackup,
  restoreFromBackup,
} from '../lib/libraryBackup';
import { formatBytes, money } from '../lib/format';
import { CorrectDialog } from '../components/CorrectDialog';
import { useIntake } from '../state/useIntake';
import { useLibrary, useLibraryLoad } from '../state/useLibrary';
import { useLibraryBackup } from '../state/useLibraryBackup';
import { useStore } from '../state/store';
import { applyCorrection, buildExportTable, invoiceTotal, tableToCsv } from '@invoice-tool/core';
import { useMemo, useRef, useState } from 'react';

function dayOf(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

type MarkFilter = 'all' | 'printed' | 'reimbursed';

export function Library() {
  const { intakeFromBytes, busy } = useIntake();
  const { state, dispatch } = useStore();
  useLibraryLoad();
  const records = useLibrary();
  const backup = useLibraryBackup();

  const [query, setQuery] = useState('');
  const [markFilter, setMarkFilter] = useState<MarkFilter>('all');
  const [month, setMonth] = useState('all');
  const [confirmClear, setConfirmClear] = useState(false);
  /** 正在校正的库记录（弹窗开着时非空） */
  const [editing, setEditing] = useState<LibraryRecord | null>(null);
  /** 备份文件的隐藏 input：按钮只负责把它点开 */
  const fileRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);

  const months = useMemo(() => {
    const set = new Set<string>();
    for (const r of records) if (r.invoice.issueDate) set.add(r.invoice.issueDate.slice(0, 7));
    return [...set].sort().reverse();
  }, [records]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return records.filter((r) => {
      if (markFilter !== 'all' && r.mark !== markFilter) return false;
      if (month !== 'all' && (r.invoice.issueDate?.slice(0, 7) ?? '') !== month) return false;
      if (!needle) return true;
      const hay = [
        r.fileName,
        r.invoice.invoiceNo ?? '',
        r.invoice.sellerName ?? '',
        r.invoice.buyerName ?? '',
        r.invoice.businessTag ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(needle);
    });
  }, [records, query, markFilter, month]);

  const stats = useMemo(() => statsOf(records), [records]);
  const shown = useMemo(() => statsOf(filtered), [filtered]);

  const table = useMemo(
    () =>
      buildExportTable(
        filtered.map((r) => r.invoice),
        {
          fields: ['issueDate', 'invoiceNo', 'kind', 'sellerName', 'total', 'mark', 'fileName'],
          marks: Object.fromEntries(filtered.map((r) => [r.invoice.id, r.mark])),
          totalsLabel: `合计 ${filtered.length} 条`,
          caption: `已报销库导出 · 共 ${filtered.length} 条 · ${dayOf(Date.now())}`,
        },
      ),
    [filtered],
  );

  const toggleMark = async (record: LibraryRecord): Promise<void> => {
    await setMark([record.sha256], record.mark === 'reimbursed' ? 'printed' : 'reimbursed');
    void pushBackup();
  };

  const remove = async (record: LibraryRecord): Promise<void> => {
    await removeFromLibrary([record.sha256]);
    void pushBackup();
    dispatch({
      type: 'toast',
      toast: {
        text: `已从本机库删除「${record.invoice.fileName}」（不影响你磁盘上的原文件）。`,
        actions: [{ label: '好', run: () => undefined }],
      },
    });
  };

  const download = async (record: LibraryRecord): Promise<void> => {
    const bytes = await readBytes(record.sha256);
    if (!bytes || bytes.byteLength === 0) {
      window.alert('这一条没存原文件（可能是在旧版本里记下的），无法下载。');
      return;
    }
    const isPdf = record.visual === 'pdf';
    const mime = isPdf
      ? 'application/pdf'
      : record.visual === 'image'
        ? 'image/*'
        : 'application/octet-stream';
    try {
      await saveBytes(bytes, record.fileName, { mime, filter: isPdf ? 'pdf' : undefined });
    } catch (err) {
      window.alert(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  /**
   * 校正已入库的记录。
   *
   * 两件事：库里那条记录换上新字段；**本次导入里如果是同一张票，也一起改** ——
   * 同一个文件同时出现在库里和当前批次是常事（「再打一份」就会这样），
   * 只改一边会让人以为没生效。
   */
  const saveCorrection = (patch: CorrectPatch): void => {
    if (!editing) return;
    const sha = editing.sha256;
    const next = applyCorrection(editing.invoice, patch);
    setEditing(null);
    void updateInvoiceFields(sha, next).then(() => {
      const twin = state.items.find((it) => it.invoice.sha256 === sha);
      if (twin) dispatch({ type: 'correct', id: twin.id, patch });
      void pushBackup();
      dispatch({ type: 'toast', toast: { text: '字段已更新', actions: [] } });
    });
  };

  const loadInto = async (list: readonly LibraryRecord[]): Promise<void> => {
    const entries: Array<{ name: string; data: Uint8Array }> = [];
    for (const record of list) {
      const bytes = await readBytes(record.sha256);
      if (bytes && bytes.byteLength > 0) entries.push({ name: record.fileName, data: bytes });
    }
    if (entries.length === 0) {
      window.alert('这些记录里没有原文件，无法加入。');
      return;
    }
    await intakeFromBytes(entries);
    dispatch({ type: 'view', view: 'merge' });
  };

  /**
   * 导出整库清单（**不含原文件**）。
   *
   * 网页版清一次浏览数据，库就没了 —— 这是唯一的自救手段。
   * 刻意**不加 BOM**：`JSON.parse` 不认 BOM，加了以后导回来会直接失败。
   */
  const exportBackup = async (): Promise<void> => {
    const at = Date.now();
    try {
      await saveText(backupJson(records, at), backupFileName(at), {
        bom: false,
        mime: 'application/json;charset=utf-8',
        filter: 'json',
      });
      dispatch({
        type: 'toast',
        toast: { text: `已导出 ${records.length} 条记录的清单（不含原文件）`, actions: [] },
      });
    } catch (err) {
      window.alert(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  /**
   * 从备份文件恢复：**只补库里没有的**，已有的不动。
   *
   * 恢复是「加」不是「覆盖」，所以这里不要求二次确认之外的额外确认；
   * 但必须说清楚一件事：原文件字节不在备份里，恢复出来的记录不能「再打一份」。
   */
  const importBackup = async (file: File): Promise<void> => {
    /**
     * 先看体积再读。`parseBackup` 的 20 万条上限是在 `JSON.parse` **之后**判的，
     * 而 `file.text()` 已经把整份读进内存了 —— 选错文件（比如一个几百 MB 的日志）
     * 会把标签页撑爆。正常备份是几十 KB，64 MB 只是挡「明显不是备份」的东西。
     */
    if (file.size > 64 * 1024 * 1024) {
      window.alert('这个文件太大了，不像是本工具导出的备份（正常只有几十 KB）。库里没有任何改动。');
      if (fileRef.current) fileRef.current.value = '';
      return;
    }
    setImporting(true);
    try {
      const parsed = parseBackup(await file.text());
      if (!parsed) {
        window.alert('这个文件读不出备份（可能不是本工具导出的，或者内容被改坏了）。库里没有任何改动。');
        return;
      }
      const missing = missingFrom(records, parsed);
      if (missing.length === 0) {
        dispatch({
          type: 'toast',
          toast: { text: '备份里的记录都已经在库里了，没有需要恢复的。', actions: [] },
        });
        return;
      }
      const ok = window.confirm(
        `备份里共 ${parsed.records.length} 条，其中 ${missing.length} 条不在当前库里。\n\n` +
          '恢复只补库里没有的，已有记录不会被覆盖。\n' +
          '原文件不在备份里 —— 恢复出来的记录可以查、可以标记，但不能「再打一份」。',
      );
      if (!ok) return;
      const count = await restoreFromBackup(parsed);
      void pushBackup();
      dispatch({
        type: 'toast',
        toast: { text: `从备份文件恢复了 ${count} 条记录。`, actions: [] },
      });
    } catch (err) {
      window.alert(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setImporting(false);
      // 清掉选中值，否则同一个文件改完再选一次不会触发 change
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>已报销库</h1>
          <p className="page-sub">
            存在这台电脑的浏览器数据库里（不上传）。记录票据信息与原文件，所以能搜索、能再打一份。
          </p>
        </div>
        <span className="spacer" />
        <div className="stat">
          <b>{stats.count}</b>
          <span>条记录 · {formatBytes(stats.bytes)}</span>
        </div>
        <div className="stat">
          <b>{stats.reimbursed}</b>
          <span>已报销 · {money(stats.total)}</span>
        </div>
      </div>

      <div className="page-body">
        <section className="card">
          <div className="row-inline">
            <input
              type="search"
              className="grow"
              placeholder="搜文件名 / 发票号码 / 销售方 / 购买方"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="seg" role="group" aria-label="状态筛选">
              {(
                [
                  ['all', '全部'],
                  ['reimbursed', '已报销'],
                  ['printed', '已打印'],
                ] as Array<[MarkFilter, string]>
              ).map(([value, label]) => (
                <button key={value} type="button" aria-pressed={markFilter === value} onClick={() => setMarkFilter(value)}>
                  {label}
                </button>
              ))}
            </div>
            <select value={month} onChange={(e) => setMonth(e.target.value)} aria-label="开票月份">
              <option value="all">所有月份</option>
              {months.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </div>
          <div className="row-inline">
            <span className="muted">
              筛选出 {filtered.length} 条 · 金额 {money(shown.total)} · 已报销 {shown.reimbursed} 条
            </span>
            <span className="spacer" />
            <button
              type="button"
              className="btn btn-sm"
              disabled={filtered.length === 0}
              onClick={() => {
                void saveText(tableToCsv(table), `已报销库-${dayOf(Date.now())}.csv`, {
                  filter: 'csv',
                }).catch((err: unknown) =>
                  window.alert(`导出失败：${err instanceof Error ? err.message : String(err)}`),
                );
              }}
            >
              导出筛选结果 CSV
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={filtered.length === 0 || busy}
              onClick={() => void loadInto(filtered)}
            >
              加进本次导入
            </button>
          </div>
        </section>

        {/* 有情况才出现：桌面版每次库变动都会留一份清单备份，库被清过就能看出来 */}
        {backup.missing.length > 0 && (
          <section className="card">
            <h2>本机备份里有 {backup.missing.length} 条不在这个库里</h2>
            <p className="muted">
              备份在应用数据目录里（帮助 → 打开数据目录），不受「清浏览数据」影响。
              恢复只补记录与报销状态；原文件字节不在备份里，恢复出来的记录不能「再打一份」。
            </p>
            <div className="row-inline">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={backup.restoring}
                onClick={() => {
                  void backup.restore().then((count) =>
                    dispatch({
                      type: 'toast',
                      toast: {
                        text: `从备份恢复了 ${count} 条记录。`,
                        actions: [{ label: '好', run: () => undefined }],
                      },
                    }),
                  );
                }}
              >
                {backup.restoring ? '恢复中…' : '从备份恢复'}
              </button>
            </div>
          </section>
        )}

        {records.length === 0 ? (
          <section className="card">
            <h2>还是空的</h2>
            <p className="muted">
              在「合并打印」页点打印后，选择「标记已报销」，这些票就会自动进库。
              之后导入重复的票时会提前提醒你「这张上次已经报过了」。
            </p>
          </section>
        ) : filtered.length === 0 ? (
          <section className="card">
            <h2>没有符合条件的记录</h2>
            <p className="muted">换个关键词，或把筛选切回「全部」。</p>
          </section>
        ) : (
          <section className="card">
            <table className="dtable">
              <thead>
                <tr>
                  <th>开票日期</th>
                  <th>发票号码</th>
                  <th>票种</th>
                  <th>销售方</th>
                  <th>价税合计</th>
                  <th>状态</th>
                  <th>入库时间</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {filtered.map((record) => (
                  <tr key={record.sha256}>
                    <td>{record.invoice.issueDate ?? '—'}</td>
                    <td>{record.invoice.invoiceNo ?? '—'}</td>
                    <td>{record.invoice.businessTag ?? record.invoice.kind}</td>
                    <td className="ellipsis" title={record.invoice.sellerName ?? ''}>
                      {record.invoice.sellerName ?? '—'}
                    </td>
                    <td data-num="true">{money(invoiceTotal(record.invoice))}</td>
                    <td>
                      <button
                        type="button"
                        className={record.mark === 'reimbursed' ? 'mark-chip ok' : 'mark-chip'}
                        onClick={() => void toggleMark(record)}
                        title="点一下切换状态"
                      >
                        {record.mark === 'reimbursed' ? '已报销' : '已打印'}
                      </button>
                    </td>
                    <td className="muted">{dayOf(record.at)}</td>
                    <td className="row-actions">
                      <button type="button" className="link" onClick={() => setEditing(record)}>
                        {record.invoice.invoiceNo ? '校正' : '补录'}
                      </button>
                      <button type="button" className="link" onClick={() => void download(record)}>
                        下载
                      </button>
                      <button type="button" className="link" onClick={() => void loadInto([record])}>
                        再打一份
                      </button>
                      <button type="button" className="link danger" onClick={() => void remove(record)}>
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        <section className="card">
          <h2>备份与恢复</h2>
          <p className="muted">
            库存在这台电脑的浏览器里，<b>清一次浏览数据就没了</b>。导出的是一份清单
            （谁报过、报了多少、什么时候），不含发票原文件；换电脑或清过数据之后导回来，
            记录与报销状态都还在。
          </p>
          <div className="row-inline">
            <button
              type="button"
              className="btn btn-sm"
              disabled={records.length === 0}
              onClick={() => void exportBackup()}
            >
              导出备份文件
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={importing}
              onClick={() => fileRef.current?.click()}
            >
              {importing ? '读取中…' : '从备份文件恢复'}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept=".json,application/json"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void importBackup(file);
              }}
            />
          </div>
        </section>

        {records.length > 0 && (
          <section className="card">
            <h2>清理</h2>
            <p className="muted">
              库里现在存着 {formatBytes(stats.bytes)} 的原文件。删掉记录不会删你磁盘上的发票原件。
            </p>
            <div className="row-inline">
              {confirmClear ? (
                <>
                  <span>确定清空整个库？这一步不可撤销。</span>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => {
                      // 刻意不 push 空的备份：备份是保险，别被一次误清空带走
                      void clearLibrary();
                      setConfirmClear(false);
                    }}
                  >
                    确定清空
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setConfirmClear(false)}>
                    取消
                  </button>
                </>
              ) : (
                <button type="button" className="btn btn-sm" onClick={() => setConfirmClear(true)}>
                  清空整个库
                </button>
              )}
            </div>
          </section>
        )}
      </div>

      {editing && (
        <CorrectDialog
          invoice={editing.invoice}
          source={
            editing.visual === 'none'
              ? undefined
              : async () => {
                  const data = await readBytes(editing.sha256);
                  if (!data || data.byteLength === 0) return undefined;
                  return {
                    data,
                    visual: editing.visual,
                    fileName: editing.fileName,
                    pageCount: editing.invoice.pageCount,
                    key: editing.sha256,
                  };
                }
          }
          onSave={saveCorrection}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

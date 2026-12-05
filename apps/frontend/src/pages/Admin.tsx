import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, rupees } from '../api';

interface Pay { id: string; applicationId: string; kind: string; status: string; amountPaise: number; needsReconciliation: boolean; gatewayTxnId: string | null; initiatedAt: string; refund: { status: string } | null }
interface Group { status: string; kind: string; count: number; amountPaise: number }

export function Admin() {
  const qc = useQueryClient();
  const [onlyFlagged, setOnlyFlagged] = useState(false);
  const summary = useQuery({ queryKey: ['summary'], queryFn: async () => (await api<{ groups: Group[] }>('/admin/payments/summary')).data.groups, refetchInterval: 5000 });
  const list = useQuery({
    queryKey: ['payments', onlyFlagged],
    queryFn: async () => (await api<{ items: Pay[]; total: number }>(`/admin/payments${onlyFlagged ? '?needsReconciliation=true' : ''}`)).data,
    refetchInterval: 5000,
  });
  const reconcile = useMutation({
    mutationFn: (paymentId?: string) => api<Record<string, unknown>>('/admin/payments/reconcile', { method: 'POST', body: paymentId ? { paymentId } : {} }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['payments'] }); qc.invalidateQueries({ queryKey: ['summary'] }); },
  });

  return (
    <>
      <div className="card">
        <h2>Payments overview</h2>
        {summary.isLoading ? <p>Loading…</p> : summary.error ? <div className="err">{(summary.error as Error).message}</div> : !summary.data?.length ? <p>No payments yet.</p> : (
          <table><thead><tr><th>Type</th><th>Status</th><th>Count</th><th>Amount</th></tr></thead>
            <tbody>{summary.data.map((g) => <tr key={g.kind + g.status}><td>{g.kind}</td><td><span className={`badge ${g.status}`}>{g.status}</span></td><td>{g.count}</td><td>{rupees(g.amountPaise)}</td></tr>)}</tbody></table>
        )}
      </div>
      <div className="card">
        <h2>Payments & reconciliation</h2>
        <label><input type="checkbox" checked={onlyFlagged} onChange={(e) => setOnlyFlagged(e.target.checked)} />Only payments needing reconciliation</label>
        <button className="primary" disabled={reconcile.isPending} onClick={() => reconcile.mutate(undefined)}>Reconcile all unresolved payments now</button>
        {reconcile.data && <div className="ok">Reconciliation result: {JSON.stringify(reconcile.data.data)}</div>}
        {reconcile.error && <div className="err">{(reconcile.error as Error).message}</div>}
        {list.isLoading ? <p>Loading…</p> : list.error ? <div className="err">{(list.error as Error).message}</div> : !list.data?.items.length ? <p>Nothing to show.</p> : (
          <table><thead><tr><th>When</th><th>Type</th><th>Amount</th><th>Status</th><th>Gateway txn</th><th>Refund</th><th /></tr></thead>
            <tbody>{list.data.items.map((p) => (
              <tr key={p.id}><td>{new Date(p.initiatedAt).toLocaleString()}</td><td>{p.kind}</td><td>{rupees(p.amountPaise)}</td>
                <td><span className={`badge ${p.status}`}>{p.status}</span>{p.needsReconciliation && ' ⚠'}</td><td>{p.gatewayTxnId ?? '—'}</td><td>{p.refund?.status ?? '—'}</td>
                <td>{(p.needsReconciliation || ['INITIATED', 'PENDING'].includes(p.status)) && <button onClick={() => reconcile.mutate(p.id)}>Reconcile</button>}</td></tr>
            ))}</tbody></table>
        )}
      </div>
    </>
  );
}

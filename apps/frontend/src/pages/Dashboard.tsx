import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, gatewayControl, gatewayPay, rupees } from '../api';
import { SeatAndCard } from './SeatAndCard';

interface Payment { id: string; kind: string; status: string; amountPaise: number; needsReconciliation: boolean; initiatedAt: string }
interface Application { id: string; applicationNumber: string; status: string; examId: string; payments: Payment[]; history: Array<{ status: string; note: string | null; createdAt: string }> }
interface Catalog { exams: Array<{ examId: string; name: string; examDate: string; feePaise: number }>; districts: Array<{ districtId: string; name: string }> }

const OPEN = ['INITIATED', 'PENDING'];

export function Dashboard() {
  const qc = useQueryClient();
  const apps = useQuery({
    queryKey: ['applications'],
    queryFn: async () => (await api<{ items: Application[] }>('/applications')).data.items,
    // Poll only while a payment is unresolved: the callback arrives asynchronously from the gateway.
    refetchInterval: (q) => (q.state.data?.some((a) => a.payments.some((p) => OPEN.includes(p.status))) ? 2000 : false),
  });
  const catalog = useQuery({ queryKey: ['catalog'], queryFn: async () => (await api<Catalog>('/catalog')).data });

  if (apps.isLoading || catalog.isLoading) return <p>Loading…</p>;
  if (apps.error) return <div className="err">{(apps.error as Error).message}</div>;
  if (catalog.error) return <div className="err">{(catalog.error as Error).message}</div>;

  const app = apps.data?.[0];
  return (
    <>
      {app ? <ApplicationCard app={app} onChange={() => qc.invalidateQueries({ queryKey: ['applications'] })} /> : <ApplyForm catalog={catalog.data!} onDone={() => qc.invalidateQueries({ queryKey: ['applications'] })} />}
      {app && ['PAID', 'ALLOCATED'].includes(app.status) && <SeatAndCard />}
      <SimulatorPanel />
    </>
  );
}

function ApplyForm({ catalog, onDone }: { catalog: Catalog; onDone: () => void }) {
  const [examId, setExamId] = useState(catalog.exams[0]?.examId ?? '');
  const [prefs, setPrefs] = useState<string[]>(['', '', '']);
  const [needsScribe, setScribe] = useState(false);
  const [needsGroundFloor, setGround] = useState(false);
  const m = useMutation({ mutationFn: () => api('/applications', { method: 'POST', body: { examId, preferences: prefs, needsScribe, needsGroundFloor } }), onSuccess: onDone });
  if (!catalog.exams.length) return <div className="warn">No examination is open yet (ask an admin to run the seed script).</div>;
  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
      <h2>Apply</h2>
      <label>Examination</label>
      <select value={examId} onChange={(e) => setExamId(e.target.value)}>{catalog.exams.map((x) => <option key={x.examId} value={x.examId}>{x.name} — {x.examDate} — fee {rupees(x.feePaise)}</option>)}</select>
      {[0, 1, 2].map((i) => (
        <div key={i}>
          <label>District preference {i + 1}</label>
          <select required value={prefs[i]} onChange={(e) => setPrefs(prefs.map((p, j) => (j === i ? e.target.value : p)))}>
            <option value="">Select…</option>
            {catalog.districts.filter((d) => !prefs.includes(d.districtId) || prefs[i] === d.districtId).map((d) => <option key={d.districtId} value={d.districtId}>{d.name}</option>)}
          </select>
        </div>
      ))}
      <label><input type="checkbox" checked={needsScribe} onChange={(e) => setScribe(e.target.checked)} />I need a scribe</label>
      <label><input type="checkbox" checked={needsGroundFloor} onChange={(e) => setGround(e.target.checked)} />I need a ground-floor seat</label>
      {m.error && <div className="err">{(m.error as Error).message}</div>}
      <button className="primary" disabled={m.isPending || prefs.some((p) => !p)}>{m.isPending ? 'Submitting…' : 'Submit application'}</button>
    </form>
  );
}

function ApplicationCard({ app, onChange }: { app: Application; onChange: () => void }) {
  const examPayments = app.payments.filter((p) => p.kind === 'EXAM_FEE');
  const live = examPayments.find((p) => ['INITIATED', 'PENDING', 'SUCCEEDED', 'WAIVED'].includes(p.status));
  const keyName = `payKey:${app.id}`;
  const [notice, setNotice] = useState<{ kind: 'ok' | 'warn'; text: string } | null>(null);

  const pay = useMutation({
    mutationFn: async () => {
      // ONE idempotency key per attempt, kept in sessionStorage: a double click or page refresh re-sends the SAME key,
      // so the server returns the same payment instead of starting a second charge.
      let key = sessionStorage.getItem(keyName);
      if (!key) { key = crypto.randomUUID(); sessionStorage.setItem(keyName, key); }
      return api<{ id: string; status: string; checkoutUrl?: string }>(`/applications/${app.id}/payments`, { method: 'POST', body: {}, headers: { 'idempotency-key': key } });
    },
    onSuccess: (r) => {
      if (r.status === 202) setNotice({ kind: 'warn', text: 'The payment gateway did not answer in time. Your payment status is UNKNOWN, not failed. Do NOT pay again — we are confirming with the gateway automatically.' });
      else setNotice({ kind: 'ok', text: 'Payment started. Complete it at the bank page below.' });
      if (r.data.checkoutUrl) sessionStorage.setItem(`checkout:${app.id}`, r.data.checkoutUrl);
      onChange();
    },
  });
  const checkout = sessionStorage.getItem(`checkout:${app.id}`);
  const failedLast = examPayments[0]?.status === 'FAILED';
  if (failedLast) sessionStorage.removeItem(keyName); // a FAILED attempt is final; the next click starts a fresh attempt

  return (
    <div className="card">
      <h2>Application {app.applicationNumber}</h2>
      <p>Status: <span className={`badge ${app.status}`}>{app.status}</span></p>
      {live?.status === 'WAIVED' && <div className="ok">Your fee is waived. Nothing to pay.</div>}
      {live?.status === 'SUCCEEDED' && <div className="ok">Fee paid: {rupees(live.amountPaise)}. You will be charged only once.</div>}
      {live && OPEN.includes(live.status) && checkout && live.status === 'INITIATED' && (
        <button className="primary" onClick={async () => { await gatewayPay(checkout); onChange(); }}>Complete payment at bank (simulator)</button>
      )}
      {(!live || failedLast) && (
        <button className="primary" disabled={pay.isPending} onClick={() => pay.mutate()}>{pay.isPending ? 'Contacting gateway…' : `Pay ${rupees(50000)}`}</button>
      )}
      {live && live.status === 'PENDING' && <div className="warn">Payment outcome unknown — waiting for the gateway to confirm. Please do not pay again.</div>}
      {notice && <div className={notice.kind}>{notice.text}</div>}
      {pay.error && <div className="err">{(pay.error as Error).message}</div>}

      <h3>Payment history</h3>
      {app.payments.length === 0 ? <p>No payments yet.</p> : (
        <table><thead><tr><th>When</th><th>Type</th><th>Amount</th><th>Status</th></tr></thead>
          <tbody>{app.payments.map((p) => <tr key={p.id}><td>{new Date(p.initiatedAt).toLocaleString()}</td><td>{p.kind}</td><td>{rupees(p.amountPaise)}</td><td><span className={`badge ${p.status}`}>{p.status}</span>{p.needsReconciliation && ' ⚠ under review'}</td></tr>)}</tbody></table>
      )}
      <h3>Status timeline</h3>
      <ul>{app.history.map((h, i) => <li key={i}>{h.status} — {h.note} <small>({new Date(h.createdAt).toLocaleTimeString()})</small></li>)}</ul>
    </div>
  );
}

/** Developer tool: injects failures into the gateway SIMULATOR so you can watch the system stay correct. */
function SimulatorPanel() {
  const [cfg, setCfg] = useState({ timeoutOnCreate: false, autoPayOnCreate: false, duplicateCallbacks: 0, duplicateNewIds: 0, conflictingCallback: false, failPayments: false });
  const [msg, setMsg] = useState('');
  const apply = async (patch: Partial<typeof cfg>) => {
    const next = { ...cfg, ...patch };
    setCfg(next);
    try { await gatewayControl(next); setMsg('Simulator updated'); } catch { setMsg('Cannot reach the gateway simulator'); }
  };
  return (
    <div className="card">
      <h3>Gateway simulator (demo controls)</h3>
      <small>Inject failures, then pay and watch the payment history. {msg}</small>
      <label><input type="checkbox" checked={cfg.timeoutOnCreate} onChange={(e) => apply({ timeoutOnCreate: e.target.checked, autoPayOnCreate: e.target.checked })} />Timeout: gateway takes the money but never answers the request</label>
      <label><input type="checkbox" checked={cfg.duplicateCallbacks > 0} onChange={(e) => apply({ duplicateCallbacks: e.target.checked ? 3 : 0, duplicateNewIds: e.target.checked ? 2 : 0 })} />Send the success callback several times (same and new event ids)</label>
      <label><input type="checkbox" checked={cfg.conflictingCallback} onChange={(e) => apply({ conflictingCallback: e.target.checked })} />Also send a conflicting FAILED callback after success</label>
      <label><input type="checkbox" checked={cfg.failPayments} onChange={(e) => apply({ failPayments: e.target.checked })} />Customer payment fails</label>
    </div>
  );
}

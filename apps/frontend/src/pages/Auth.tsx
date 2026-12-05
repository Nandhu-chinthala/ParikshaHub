import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { api, session } from '../api';

export function AuthPage({ mode }: { mode: 'login' | 'register' }) {
  const nav = useNavigate();
  const [f, setF] = useState({ email: '', password: '', fullName: '', dateOfBirth: '2000-01-01', phone: '+919999900000', category: 'GENERAL' });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  const login = async () => {
    const { data } = await api<{ token: string; role: string }>('/auth/login', { method: 'POST', body: { email: f.email, password: f.password } });
    session.set(data.token, data.role);
    nav(data.role === 'CANDIDATE' ? '/' : data.role === 'EXAM_ADMIN' ? '/exam-admin' : '/admin');
  };
  const m = useMutation({
    mutationFn: async () => {
      if (mode === 'register') await api('/auth/register', { method: 'POST', body: f });
      await login();
    },
  });

  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
      <h2>{mode === 'login' ? 'Log in' : 'Register as a candidate'}</h2>
      <label>Email</label>
      <input type="email" required value={f.email} onChange={set('email')} autoComplete="username" />
      <label>Password {mode === 'register' && <small>(min 10 characters)</small>}</label>
      <input type="password" required minLength={mode === 'register' ? 10 : 1} value={f.password} onChange={set('password')} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} />
      {mode === 'register' && (
        <>
          <label>Full name</label><input required value={f.fullName} onChange={set('fullName')} />
          <label>Date of birth</label><input type="date" required value={f.dateOfBirth} onChange={set('dateOfBirth')} />
          <label>Phone</label><input required value={f.phone} onChange={set('phone')} />
          <label>Category <small>(SC / ST / PWD get a full fee waiver, decided by the server)</small></label>
          <select value={f.category} onChange={set('category')}>{['GENERAL', 'OBC', 'SC', 'ST', 'PWD'].map((c) => <option key={c}>{c}</option>)}</select>
        </>
      )}
      {m.error && <div className="err">{(m.error as Error).message}</div>}
      <button className="primary" disabled={m.isPending}>{m.isPending ? 'Please wait…' : mode === 'login' ? 'Log in' : 'Register'}</button>
      <p>{mode === 'login' ? <Link to="/register">Create an account</Link> : <Link to="/login">I already have an account</Link>}</p>
    </form>
  );
}

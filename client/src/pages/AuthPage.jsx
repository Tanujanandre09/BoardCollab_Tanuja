import { useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { useLocation, useNavigate, Link } from 'react-router-dom';
import { login, register } from '../store/authSlice.js';

export default function AuthPage({ mode = 'login' }) {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const location = useLocation();
  const { status, error } = useSelector((s) => s.auth);
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const isRegister = mode === 'register';

  const submit = async (e) => {
    e.preventDefault();
    const action = isRegister ? register(form) : login(form);
    const res = await dispatch(action);
    if (!res.error) navigate(location.state?.from || '/', { replace: true });
  };
  const field = (k) => ({ value: form[k], onChange: (e) => setForm({ ...form, [k]: e.target.value }) });

  return (
    <div className="auth-page">
      <form className="card auth-card" onSubmit={submit}>
        <div className="brand">
          <img src="/favicon.svg" alt="" width="36" height="36" />
          <h1>BoardCollab</h1>
        </div>
        <p className="muted">{isRegister ? 'Create an account to start collaborating.' : 'Sign in to your boards.'}</p>
        {isRegister && (
          <label>
            Name
            <input required maxLength={60} autoComplete="name" {...field('name')} />
          </label>
        )}
        <label>
          Email
          <input required type="email" autoComplete="email" {...field('email')} />
        </label>
        <label>
          Password
          <input required type="password" minLength={isRegister ? 8 : 1} autoComplete={isRegister ? 'new-password' : 'current-password'} {...field('password')} />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="primary" type="submit" disabled={status === 'loading'}>
          {status === 'loading' ? 'Please wait…' : isRegister ? 'Create account' : 'Sign in'}
        </button>
        <p className="muted small">
          {isRegister ? (
            <>
              Already have an account? <Link to="/login">Sign in</Link>
            </>
          ) : (
            <>
              New here? <Link to="/register">Create an account</Link>
            </>
          )}
        </p>
      </form>
    </div>
  );
}

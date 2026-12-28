import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import axios from 'axios';
import { useAuth } from '../contexts/AuthContext';
import logoImage from '../assets/TheNestLogo.png';
import { Eye, EyeOff, LogIn } from 'lucide-react';

const Login = () => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [mfaToken, setMfaToken] = useState(null); // set while waiting for the authentication code
  const [code, setCode] = useState('');
  
  const { login, loginWithCode } = useAuth();
  const navigate = useNavigate();

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError('');

    const result = mfaToken ? await loginWithCode(mfaToken, code) : await login(username, password);
    
    if (result.success) {
      navigate('/dashboard');
    } else if (result.mfaToken) {
      setMfaToken(result.mfaToken);
    } else {
      setError(result.error);
      setCode('');
      if (result.restart) {
        setMfaToken(null);
      }
    }
    
    setLoading(false);
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-slate-900 via-purple-900 to-slate-900 py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-md w-full stack">
        <div className="glass rounded-xl p-8 border border-purple-500/20">
          <div className="flex flex-col items-center">
            <img 
              src={logoImage} 
              alt="The Nest Logo" 
              className="h-16 w-16 rounded mb-4"
            />
            <h2 className="text-center text-3xl font-extrabold text-white">
              Sign in to The Nest
            </h2>
          </div>  
          <form className="mt-8 stack" onSubmit={handleSubmit}>
            {error && (
              <div className="bg-red-900/50 border border-red-500/30 text-red-300 px-4 py-3 rounded">
                {error}
              </div>
            )}
          
          {mfaToken ? (
            <div>
              <label htmlFor="code" className="label">
                Authentication code
              </label>
              <input
                key="code"
                id="code"
                name="code"
                type="text"
                autoComplete="one-time-code"
                autoFocus
                required
                className="input"
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
              <p className="mt-2 text-xs text-gray-400">
                Enter the 6-digit code from your authenticator app, or a recovery code.
              </p>
            </div>
          ) : (
          <div className="stack">
              <div>
                <label htmlFor="username" className="label">
                  Username
                </label>
                <input
                  id="username"
                  name="username"
                  type="text"
                  autoComplete="username"
                  required
                  className="input"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                />
              </div>
              
              <div>
                <label htmlFor="password" className="label">
                  Password
                </label>
                <div className="relative">
                  <input
                    id="password"
                    name="password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    required
                    className="input pr-10"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <button
                    type="button"
                    className="absolute inset-y-0 right-0 pr-3 flex items-center"
                    onClick={() => setShowPassword(!showPassword)}
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4 text-gray-400" />
                    ) : (
                      <Eye className="h-4 w-4 text-gray-400" />
                    )}
                  </button>
                </div>
              </div>
            </div>
          )}

            <div>
              <button
                type="submit"
                disabled={loading}
                className="btn-primary w-full"
              >
                {loading ? 'Signing in...' : 'Sign in'}
              </button>
              {mfaToken && (
                <button
                  type="button"
                  onClick={() => { setMfaToken(null); setCode(''); setError(''); }}
                  className="btn-secondary w-full mt-2"
                >
                  Back
                </button>
              )}
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};

export default Login;

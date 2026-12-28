import React, { useState } from 'react';
import axios from 'axios';
import qrcode from 'qrcode-generator';
import { ShieldCheck } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';

// Drawn in the browser as SVG, so the key is never sent to a QR code service
const QrCode = ({ text }) => {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();

  const margin = 4;
  const count = qr.getModuleCount();
  let path = '';
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (qr.isDark(row, col)) path += `M${col + margin} ${row + margin}h1v1h-1z`;
    }
  }

  const size = count + margin * 2;
  return (
    <svg viewBox={`0 0 ${size} ${size}`} className="w-48 h-48 rounded" shapeRendering="crispEdges" role="img" aria-label="QR code">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
};

const MfaSettings = () => {
  const { user, updateUser, updateToken } = useAuth();
  const [step, setStep] = useState(null); // null, 'password', 'confirm', 'recovery' or 'disable'
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [setup, setSetup] = useState(null);
  const [recoveryCodes, setRecoveryCodes] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const goTo = (nextStep) => {
    setStep(nextStep);
    setPassword('');
    setCode('');
    setError('');
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError('');

    try {
      if (step === 'password') {
        const response = await axios.post('/api/auth/mfa/setup', { password });
        setSetup(response.data);
        goTo('confirm');
      } else if (step === 'confirm') {
        const response = await axios.post('/api/auth/mfa/enable', { code });
        updateToken(response.data.token);
        updateUser({ mfa_enabled: 1 });
        setRecoveryCodes(response.data.recoveryCodes);
        setSetup(null);
        goTo('recovery');
      } else {
        await axios.post('/api/auth/mfa/disable', { password, code });
        updateUser({ mfa_enabled: 0 });
        goTo(null);
      }
    } catch (error) {
      setCode('');
      setError(error.response?.data?.error || 'Something went wrong, please try again');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="glass rounded-xl px-2 sm:px-4 pt-1.5 pb-4 sm:pt-2 sm:pb-6 border border-purple-500/20">
      <h2 className="text-xl font-semibold text-white flex items-center mb-4">
        <ShieldCheck className="h-5 w-5 mr-2 text-purple-400" />
        Two-Factor Authentication
      </h2>

      {step === null && (
        <div className="flex items-center justify-between space-x-4">
          <p className="text-sm text-gray-300">
            {user?.mfa_enabled
              ? 'On — signing in needs a code from your authenticator app.'
              : 'Off — turn it on to also ask for a code from an authenticator app when you sign in.'}
          </p>
          <button
            onClick={() => goTo(user?.mfa_enabled ? 'disable' : 'password')}
            className={user?.mfa_enabled ? 'btn-secondary' : 'btn-primary'}
          >
            {user?.mfa_enabled ? 'Turn Off' : 'Turn On'}
          </button>
        </div>
      )}

      {step === 'recovery' && (
        <div className="space-y-4">
          <p className="text-sm text-gray-300">
            Two-factor authentication is on. Save these recovery codes somewhere safe — each one signs you in once
            if you lose your authenticator app. They won't be shown again.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 p-4 bg-slate-800/50 rounded-lg border border-slate-700 font-mono text-sm text-white">
            {recoveryCodes.map((recoveryCode) => <span key={recoveryCode}>{recoveryCode}</span>)}
          </div>
          <button onClick={() => { setRecoveryCodes([]); goTo(null); }} className="btn-primary w-full">
            I've Saved Them
          </button>
        </div>
      )}

      {(step === 'password' || step === 'confirm' || step === 'disable') && (
        <form onSubmit={handleSubmit} className="space-y-4">
          {step === 'confirm' && setup && (
            <>
              <p className="text-sm text-gray-300">
                Scan this with your authenticator app, then enter the code it shows.
              </p>
              <QrCode text={setup.otpauthUrl} />
              <p className="text-sm text-gray-300">
                Can't scan it? Enter this key instead:{' '}
                <span className="font-mono text-white break-all">{setup.secret.match(/.{4}/g).join(' ')}</span>
              </p>
            </>
          )}
          {step !== 'confirm' && (
            <div>
              <label htmlFor="mfa-password" className="block text-sm font-medium text-gray-300 mb-2">Current Password</label>
              <input
                id="mfa-password"
                type="password"
                autoComplete="current-password"
                required
                className="input"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          )}
          {step !== 'password' && (
            <div>
              <label htmlFor="mfa-code" className="block text-sm font-medium text-gray-300 mb-2">
                {step === 'disable' ? 'Authentication Code or Recovery Code' : 'Authentication Code'}
              </label>
              <input
                id="mfa-code"
                type="text"
                autoComplete="one-time-code"
                required
                className="input"
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </div>
          )}
          {error && <div className="text-sm text-red-400">{error}</div>}
          <div className="flex space-x-2">
            <button type="submit" disabled={loading} className="btn-primary flex-1">
              {step === 'disable' ? 'Turn Off' : 'Continue'}
            </button>
            <button type="button" onClick={() => { setSetup(null); goTo(null); }} className="btn-secondary flex-1">
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
};

export default MfaSettings;

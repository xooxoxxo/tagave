/**
 * /device?user_code=…: a terminal (the tagave CLI) asks to sign in to this
 * account. Outside the app frame, like sign-in; signed out, App sends the
 * person to /login and back here with the code (deviceCode.ts). Inside
 * another site's frame nothing can be approved.
 */
import { useState } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useMe } from '../../lib/auth/useAuth';
import { isFramed } from '../onboarding/ConnectConsentPage';
import { DeviceApprove, DeviceShell } from './DeviceApprove';
import { displayUserCode, rememberDeviceCode } from './deviceCode';
import { useDeviceApproval } from './useDeviceApproval';

export function DeviceApprovePage() {
  const { user_code: code } = useSearch({ from: '/device' });
  const navigate = useNavigate();
  const { data: user } = useMe();
  const [framed] = useState(isFramed);
  const { state, flow, dialog } = useDeviceApproval({ code, account: user ? user.email : null, framed });

  if (!user && !framed) {
    return (
      <DeviceShell>
        <DeviceApprove
          state={{ step: 'signed-out', code: code ? displayUserCode(code) : null }}
          onSignIn={() => {
            rememberDeviceCode(code);
            void navigate({ to: '/login' });
          }}
        />
      </DeviceShell>
    );
  }
  return (
    <>
      <DeviceShell>
        <DeviceApprove
          state={state.step}
          pending={state.pending}
          error={state.error}
          framed={framed}
          onCodeChange={flow.setCode}
          onContinue={() => void flow.submit()}
          onDecide={(d) => void flow.decide(d)}
          onDifferentCode={flow.differentCode}
        />
      </DeviceShell>
      {dialog}
    </>
  );
}

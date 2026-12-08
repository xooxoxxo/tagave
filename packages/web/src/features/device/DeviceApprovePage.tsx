/**
 * /device?user_code=…: a terminal (the tagave CLI) asks to sign in to this
 * account. Outside the app frame, like sign-in; signed out, App sends the
 * person to /login and back here with the code (deviceCode.ts). Inside
 * another site's frame nothing can be approved.
 */
import { useState } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { AUTH_QUERY_KEY, useMe } from '../../lib/auth/useAuth';
import { isFramed } from '../../lib/framed';
import { DeviceApprove, DeviceShell } from './DeviceApprove';
import { displayUserCode, pageDeviceCode, rememberDeviceCode } from './deviceCode';
import { useDeviceApproval } from './useDeviceApproval';

export function DeviceApprovePage() {
  const { user_code: code } = useSearch({ from: '/device' });
  const navigate = useNavigate();
  const { data: user } = useMe();
  const [framed] = useState(isFramed);
  const { state, flow, dialog } = useDeviceApproval({ code, signedIn: Boolean(user), framed });

  const shownCode = pageDeviceCode(code);
  const queryClient = useQueryClient();
  const signIn = () => {
    if (!framed) rememberDeviceCode(shownCode);
    // the session ended under the page (401): ask again, and App sends to /login once it is gone
    if (user) void queryClient.invalidateQueries({ queryKey: AUTH_QUERY_KEY });
    else void navigate({ to: '/login' });
  };

  if (!user && !framed) {
    return (
      <DeviceShell>
        <DeviceApprove state={{ step: 'signed-out', code: typeof shownCode === 'string' && shownCode ? displayUserCode(shownCode) : null }} onSignIn={signIn} />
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
          onSignIn={signIn}
        />
      </DeviceShell>
      {dialog}
    </>
  );
}

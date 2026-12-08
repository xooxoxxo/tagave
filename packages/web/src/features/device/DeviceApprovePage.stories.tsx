import type { Meta, StoryObj } from '@storybook/react-vite';
import { StepUpDialog } from '../../app/access/StepUpDialog';
import { DeviceApprove, DeviceShell, type DeviceApproveProps, type DeviceStep } from './DeviceApprove';

const request = { userCode: 'WDJB-MJHT', clientName: 'tagave CLI', terminalName: 'tagave on studio' };
const account = 'deniz@example.com';

const states = {
  enter: { step: 'enter', code: '' },
  enterWrong: { step: 'enter', code: 'WDJB-MJHX', error: 'No such code.' },
  confirm: { step: 'confirm', request, account },
  approved: { step: 'approved', terminalName: request.terminalName },
  denied: { step: 'denied', terminalName: request.terminalName },
  expired: { step: 'expired', code: request.userCode },
  signedOut: { step: 'signed-out', code: request.userCode },
} satisfies Record<string, DeviceStep>;

function Page({ stepUp = false, ...props }: DeviceApproveProps & { stepUp?: boolean }) {
  return (
    <>
      <DeviceShell>
        <DeviceApprove {...props} />
      </DeviceShell>
      {stepUp && <StepUpDialog action={`Approve terminal ${request.userCode}`} methods={['passkey', 'totp']} onDone={() => undefined} onCancel={() => undefined} />}
    </>
  );
}

const meta = {
  title: 'Pages/Device approve',
  component: Page,
  // no screenshot baselines yet (they are made in the CI image: storybook-tests/docker.sh)
  tags: ['no-shot'],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: '/device: a terminal asks to sign in to this account with a device code. One step: a prefilled code goes straight to the confirm view; entry sits behind Different code.',
      },
    },
  },
} satisfies Meta<typeof Page>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Confirm: Story = { name: 'Confirm (from the link)', args: { state: states.confirm } };
export const EnterCode: Story = { name: 'Different code / no code', args: { state: states.enter } };
export const EnterWrong: Story = { name: 'Enter code (no such code)', args: { state: states.enterWrong } };
export const ConfirmError: Story = { name: 'Confirm (refused)', args: { state: states.confirm, error: 'Too many tries. Wait 15 minutes and try again.' } };
export const StepUp: Story = { name: 'Step-up on Approve', args: { state: states.confirm, pending: 'approve', stepUp: true } };
export const Approved: Story = { name: 'Approved', args: { state: states.approved } };
export const Denied: Story = { name: 'Denied', args: { state: states.denied } };
export const Expired: Story = { name: 'Expired', args: { state: states.expired } };
export const SignedOut: Story = { name: 'Signed out', args: { state: states.signedOut } };
export const Framed: Story = { name: 'Inside another site', args: { state: states.confirm, framed: true } };

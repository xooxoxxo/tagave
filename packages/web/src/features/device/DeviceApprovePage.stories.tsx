import type { Meta, StoryObj } from '@storybook/react-vite';
import { StepUpDialog } from '../../app/access/StepUpDialog';
import { DeviceApproveA, DeviceApproveB, DeviceShell, type DeviceApproveProps, type DeviceStep } from './DeviceApprove';

const request = { userCode: 'WDJB-MJHT', clientName: 'tagave CLI', terminalName: 'tagave on studio' };
const account = 'deniz@example.com';

const states = {
  enter: { step: 'enter', code: '' },
  enterPrefilled: { step: 'enter', code: 'WDJB-MJHT' },
  enterWrong: { step: 'enter', code: 'WDJB-MJHX', error: 'No such code.' },
  confirm: { step: 'confirm', request, account },
  approved: { step: 'approved', terminalName: request.terminalName },
  denied: { step: 'denied', terminalName: request.terminalName },
  expired: { step: 'expired', code: request.userCode },
  signedOut: { step: 'signed-out', code: request.userCode },
} satisfies Record<string, DeviceStep>;

type Direction = 'A' | 'B';

function Page({ direction, stepUp = false, ...props }: DeviceApproveProps & { direction: Direction; stepUp?: boolean }) {
  const View = direction === 'A' ? DeviceApproveA : DeviceApproveB;
  return (
    <>
      <DeviceShell>
        <View {...props} />
      </DeviceShell>
      {stepUp && <StepUpDialog action={`Approve ${request.terminalName}`} methods={['passkey', 'totp']} onDone={() => undefined} onCancel={() => undefined} />}
    </>
  );
}

const meta = {
  title: 'Pages/Device approve (pick a direction)',
  component: Page,
  // two directions for the owner to compare; the one not picked is deleted
  tags: ['no-shot'],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: '/device: a terminal asks to sign in to this account with a device code. A: two steps in the consent card (code, then confirm). B: one step; a prefilled code goes straight to the confirm view, entry sits behind Different code.',
      },
    },
  },
} satisfies Meta<typeof Page>;
export default meta;
type Story = StoryObj<typeof meta>;

export const AEnterCode: Story = { name: 'A · Enter code', args: { direction: 'A', state: states.enter } };
export const AEnterPrefilled: Story = { name: 'A · Enter code (from the link)', args: { direction: 'A', state: states.enterPrefilled } };
export const AEnterWrong: Story = { name: 'A · Enter code (no such code)', args: { direction: 'A', state: states.enterWrong } };
export const AConfirm: Story = { name: 'A · Confirm', args: { direction: 'A', state: states.confirm } };
export const AStepUp: Story = { name: 'A · Step-up on Approve', args: { direction: 'A', state: states.confirm, pending: 'approve', stepUp: true } };
export const AApproved: Story = { name: 'A · Approved', args: { direction: 'A', state: states.approved } };
export const ADenied: Story = { name: 'A · Denied', args: { direction: 'A', state: states.denied } };
export const AExpired: Story = { name: 'A · Expired', args: { direction: 'A', state: states.expired } };
export const ASignedOut: Story = { name: 'A · Signed out', args: { direction: 'A', state: states.signedOut } };

export const BConfirm: Story = { name: 'B · Confirm (from the link)', args: { direction: 'B', state: states.confirm } };
export const BEnterCode: Story = { name: 'B · Different code / no code', args: { direction: 'B', state: states.enter } };
export const BEnterWrong: Story = { name: 'B · Enter code (no such code)', args: { direction: 'B', state: states.enterWrong } };
export const BStepUp: Story = { name: 'B · Step-up on Approve', args: { direction: 'B', state: states.confirm, pending: 'approve', stepUp: true } };
export const BApproved: Story = { name: 'B · Approved', args: { direction: 'B', state: states.approved } };
export const BDenied: Story = { name: 'B · Denied', args: { direction: 'B', state: states.denied } };
export const BExpired: Story = { name: 'B · Expired', args: { direction: 'B', state: states.expired } };
export const BSignedOut: Story = { name: 'B · Signed out', args: { direction: 'B', state: states.signedOut } };

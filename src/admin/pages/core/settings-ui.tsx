/**
 * Settings building blocks for the core pages. Everything comes from the shared kit in
 * pages/integrations/settings-ui.tsx so all settings pages look the same; this file only adds a
 * switch row that reveals its extra fields while it is on.
 */
import { useId, type ReactNode } from 'react';
import { Switch } from '@cloudflare/kumo/components/switch';
import { SettingsRow } from '../integrations/settings-ui';

export { GroupActions, RowValue, SettingsGroup, SettingsPage, SettingsRow, When } from '../integrations/settings-ui';

/** On/off setting with a switch on the right; `children` (extra fields) show underneath while it is on. */
export function SettingsSwitchRow({
  label,
  help,
  checked,
  onChange,
  children,
  disabled,
}: {
  label: string;
  help?: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  children?: ReactNode;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div>
      <SettingsRow label={label} help={help} htmlFor={id}>
        <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={(v: boolean) => onChange(v)} aria-label={label} />
      </SettingsRow>
      {checked && children && <div className="flex flex-col gap-3 px-5 pb-4 sm:px-6">{children}</div>}
    </div>
  );
}

import { MonitorSmartphone, Moon, Sun } from 'lucide-react';
import {
  THEME_PREFERENCE_LABELS,
  describeThemePreference,
  nextThemePreference,
  useTheme,
  type ThemePreference,
} from '../lib/theme.ts';

interface ThemeCycleButtonProps {
  readonly className: string;
  readonly iconClassName?: string;
}

function ThemePreferenceIcon({
  preference,
  className,
}: {
  readonly preference: ThemePreference;
  readonly className?: string;
}) {
  if (preference === 'system') {
    return <MonitorSmartphone className={className} aria-hidden="true" />;
  }
  if (preference === 'light') {
    return <Sun className={className} aria-hidden="true" />;
  }
  return <Moon className={className} aria-hidden="true" />;
}

export function ThemeCycleButton({
  className,
  iconClassName = 'h-4 w-4',
}: ThemeCycleButtonProps) {
  const { preference, resolvedTheme, toggleTheme } = useTheme();
  const next = nextThemePreference(preference);
  const label = `当前主题：${describeThemePreference(
    preference,
    resolvedTheme,
  )}；点击切换至${THEME_PREFERENCE_LABELS[next]}`;

  return (
    <button
      type="button"
      onClick={() => toggleTheme()}
      aria-label={label}
      title={label}
      data-theme-toggle="cycle"
      data-theme-preference={preference}
      data-theme-resolved={resolvedTheme}
      className={className}
    >
      <ThemePreferenceIcon preference={preference} className={iconClassName} />
    </button>
  );
}

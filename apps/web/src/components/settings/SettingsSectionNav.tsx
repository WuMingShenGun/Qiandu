import { BarChart3, Cpu, DatabaseBackup, Shield } from 'lucide-react';

export type SettingsSectionKey =
  'models' | 'usage' | 'access' | 'glossary' | 'ocr' | 'backup';

interface SettingsSectionNavProps {
  readonly active: SettingsSectionKey;
  readonly appVersion?: string;
}

const activeClass = 'bg-[var(--qiandu-accent)] text-[var(--qiandu-contrast)]';
const inactiveClass =
  'border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] text-[var(--qiandu-muted)] hover:bg-[var(--qiandu-wash)] hover:text-[var(--qiandu-ink)]';

export function SettingsSectionNav({
  active,
  appVersion,
}: SettingsSectionNavProps) {
  return (
    <nav
      aria-label="设置分区"
      className="mb-5 flex flex-wrap items-center gap-2 font-sans text-xs"
    >
      <a
        href="#/settings/models"
        aria-current={active === 'models' ? 'page' : undefined}
        className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 font-medium transition ${
          active === 'models' ? activeClass : inactiveClass
        }`}
      >
        <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
        AI 助手
      </a>
      <a
        href="#/settings/usage"
        aria-current={active === 'usage' ? 'page' : undefined}
        className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 font-medium transition ${
          active === 'usage' ? activeClass : inactiveClass
        }`}
      >
        <BarChart3 className="h-3.5 w-3.5" aria-hidden="true" />
        用量统计
      </a>
      <a
        href="#/settings/access"
        aria-current={active === 'access' ? 'page' : undefined}
        className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 font-medium transition ${
          active === 'access' ? activeClass : inactiveClass
        }`}
      >
        <Shield className="h-3.5 w-3.5" aria-hidden="true" />
        访问与隐私
      </a>
      <a
        href="#/settings/glossary"
        aria-current={active === 'glossary' ? 'page' : undefined}
        className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 font-medium transition ${
          active === 'glossary' ? activeClass : inactiveClass
        }`}
      >
        术语说明
      </a>
      <a
        href="#/settings/ocr"
        aria-current={active === 'ocr' ? 'page' : undefined}
        className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 font-medium transition ${
          active === 'ocr' ? activeClass : inactiveClass
        }`}
      >
        OCR 设置
      </a>
      <a
        href="#/settings/backup"
        aria-current={active === 'backup' ? 'page' : undefined}
        className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 font-medium transition ${
          active === 'backup' ? activeClass : inactiveClass
        }`}
      >
        <DatabaseBackup className="h-3.5 w-3.5" aria-hidden="true" />
        导出与备份
      </a>
      {appVersion && (
        <span className="ml-auto whitespace-nowrap text-[var(--qiandu-muted)]">
          当前版本 v{appVersion}
        </span>
      )}
    </nav>
  );
}

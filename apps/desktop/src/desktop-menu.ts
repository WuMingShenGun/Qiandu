export interface DesktopMenuItem {
  readonly label?: string;
  readonly type?: 'normal' | 'separator';
  readonly click?: () => void;
  readonly submenu?: readonly DesktopMenuItem[];
}

interface BuildChineseHelpMenuInput {
  readonly currentVersion: string;
  readonly stagedVersion?: string | undefined;
  readonly onCheckOrInstallUpdate: () => void;
  readonly onOpenDataDir: () => void;
  readonly onShowAbout: () => void;
}

export function buildChineseHelpMenuTemplate(
  input: BuildChineseHelpMenuInput,
): DesktopMenuItem[] {
  const normalizedCurrent = input.currentVersion.trim().replace(/^v/i, '');
  const normalizedStaged = input.stagedVersion?.trim().replace(/^v/i, '');
  const updateLabel = normalizedStaged
    ? `重启并安装 v${normalizedStaged}`
    : '检查更新';

  return [
    {
      label: '帮助',
      submenu: [
        {
          label: updateLabel,
          click: input.onCheckOrInstallUpdate,
        },
        { type: 'separator' },
        {
          label: '打开数据目录',
          click: input.onOpenDataDir,
        },
        { type: 'separator' },
        {
          label: `关于潜读（v${normalizedCurrent}）`,
          click: input.onShowAbout,
        },
      ],
    },
  ];
}

import * as Dialog from '@radix-ui/react-dialog';
import { useRef, useState, type ReactNode } from 'react';
import type {
  ApplyGraphCorrectionRequest,
  GraphObject,
  GraphCluster,
  ReadingMode,
} from '@qiandu/shared';
import { TermHint } from '../shared/TermHint.tsx';

export type CorrectionNode = GraphCluster | GraphObject;
export type ApplyCorrection = (request: ApplyGraphCorrectionRequest) => void;

export function GraphCorrectionDialog({
  title,
  action,
  children,
  onCancel,
  onConfirm,
}: {
  title: string;
  action: string;
  children: ReactNode;
  onCancel: () => void;
  onConfirm: (data: FormData) => void;
}) {
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="qiandu-dialog-overlay fixed inset-0 z-[70] bg-black/30" />
        <Dialog.Content className="qiandu-dialog-panel fixed left-1/2 top-1/2 z-[71] max-h-[90vh] w-[min(90vw,30rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl bg-[var(--qiandu-paper)] p-6 text-sm text-[var(--qiandu-ink)] shadow-xl">
          <Dialog.Title className="mb-3 font-serif text-lg font-bold">
            {title}
          </Dialog.Title>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              onConfirm(new FormData(event.currentTarget));
            }}
          >
            <Dialog.Description asChild>
              <div className="space-y-3 leading-relaxed [overflow-wrap:anywhere]">
                {children}
              </div>
            </Dialog.Description>
            <div className="mt-5 flex justify-end gap-4">
              <Dialog.Close type="button">取消</Dialog.Close>
              <button className="graph-action" type="submit">
                {action}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function HideNodeOptions({ node }: { node: CorrectionNode }) {
  return (
    <>
      <p>
        「{'claim' in node ? node.claim : node.statement}
        」隐藏后将从图谱移除，不再出复习题。可随时在「已隐藏」中恢复。
      </p>
      {'claim' in node && (
        <>
          <label className="flex items-center gap-2">
            <input type="checkbox" name="cascade" defaultChecked />
            同时隐藏其下 {node.cascadeChildCount ??
              node.childObjectIds.length}{' '}
            个知识点
          </label>
          <p>取消勾选后，未归入其他论点的知识点将保留为孤立知识点。</p>
        </>
      )}
    </>
  );
}

export function GraphCorrectionMenu({
  node,
  mode,
  disabled,
  onCorrect,
  onMerge,
}: {
  node: CorrectionNode;
  mode: ReadingMode;
  disabled?: boolean;
  onCorrect: ApplyCorrection;
  onMerge: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [hiding, setHiding] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const cluster = 'claim' in node;
  const inactive = !cluster && node.status === 'disabled';
  function closeMenu() {
    setOpen(false);
    trigger.current?.focus();
  }
  return (
    <>
      <div
        className="graph-menu"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget))
            setOpen(false);
        }}
        onKeyDown={(event) => {
          if (!open) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeMenu();
            return;
          }
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          const items = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>(
              '[data-correction-action]',
            ),
          );
          const index = items.findIndex((button) => button === event.target);
          const next =
            event.key === 'ArrowDown'
              ? index + 1
              : index <= 0
                ? items.length - 1
                : index - 1;
          items[next % items.length]?.focus();
        }}
      >
        <button
          type="button"
          ref={trigger}
          className="graph-details-close"
          aria-label="节点纠错"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => setOpen(!open)}
        >
          ⋯
        </button>
        {open && (
          <div
            className="graph-menu-actions"
            role="group"
            aria-label="纠错操作"
          >
            <div>
              <button
                type="button"
                data-correction-action
                onClick={() => {
                  closeMenu();
                  setHiding(true);
                }}
              >
                标记不相关
              </button>
              <TermHint term="不相关" />
            </div>
            {!cluster && mode === 'cognitive' && (
              <div>
                <button
                  type="button"
                  data-correction-action
                  onClick={() => {
                    closeMenu();
                    onCorrect({
                      kind: inactive ? 'activate_object' : 'deactivate_object',
                      objectId: node.id,
                    });
                  }}
                >
                  {inactive ? '恢复复习' : '停用复习'}
                </button>
                <TermHint term="停用" />
              </div>
            )}
            <button
              type="button"
              data-correction-action
              onClick={() => {
                closeMenu();
                onMerge();
              }}
            >
              合并到…
            </button>
          </div>
        )}
      </div>
      {hiding && (
        <GraphCorrectionDialog
          title="标记不相关"
          action="确认隐藏"
          onCancel={() => setHiding(false)}
          onConfirm={(data) => {
            setHiding(false);
            onCorrect({
              kind: 'hide_node',
              targetLayer: cluster ? 'l1' : 'l2',
              targetId: node.id,
              ...(cluster ? { cascadeChildren: data.has('cascade') } : {}),
            });
          }}
        >
          <HideNodeOptions node={node} />
        </GraphCorrectionDialog>
      )}
    </>
  );
}

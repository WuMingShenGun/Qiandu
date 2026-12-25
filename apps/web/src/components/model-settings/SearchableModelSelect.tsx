import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
} from 'react';
import { Check, ChevronDown } from 'lucide-react';
import {
  MODEL_TIERS,
  type ModelCatalogEntry,
  type ModelTier,
} from '@qiandu/shared';
import { formatModelOptionLabel } from '../shared/model-defaults.ts';
import { matchesModelKeywords } from './constants.ts';

interface SearchableOption {
  readonly key: string;
  readonly modelId: string | null;
  readonly label: string;
  readonly sublabel?: string;
}

interface SearchableOptionGroup {
  readonly key: string;
  readonly label: string;
  readonly options: readonly SearchableOption[];
}

interface SearchableModelSelectProps {
  readonly ariaLabel: string;
  readonly tier: ModelTier;
  readonly tierLabels: Readonly<Record<ModelTier, string>>;
  readonly models: readonly ModelCatalogEntry[];
  readonly selectedId: string | null;
  readonly missingId: string | null;
  readonly providerNameOf: (model: ModelCatalogEntry) => string;
  readonly authHintOf: (model: ModelCatalogEntry) => string | null;
  readonly disabled?: boolean;
  readonly onSelect: (modelId: string | null) => void;
}

const AUTO_LABEL = '自动选择同档模型';

function SearchableOptionRow({
  id,
  option,
  isActive,
  isSelected,
  onHover,
  onSelect,
}: {
  readonly id: string;
  readonly option: SearchableOption;
  readonly isActive: boolean;
  readonly isSelected: boolean;
  readonly onHover: () => void;
  readonly onSelect: (modelId: string | null) => void;
}) {
  return (
    <div
      id={id}
      role="option"
      aria-selected={isSelected}
      data-value={option.modelId === null ? '' : `model:${option.modelId}`}
      data-active={isActive ? 'true' : undefined}
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={onHover}
      onClick={() => onSelect(option.modelId)}
      className={`flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-xs ${
        isActive
          ? 'bg-[var(--qiandu-wash)] text-[var(--qiandu-ink)]'
          : 'text-[var(--qiandu-ink)]'
      } ${isSelected ? 'font-medium' : ''}`}
    >
      <div className="min-w-0 flex-1">
        <span data-option-label="true" className="block truncate">
          {option.label}
        </span>
        {option.sublabel && (
          <span className="block truncate font-mono text-[10px] text-[var(--qiandu-muted)]">
            {option.sublabel}
          </span>
        )}
      </div>
      {isSelected && (
        <Check
          className="h-3.5 w-3.5 shrink-0 text-[var(--qiandu-accent)]"
          aria-hidden="true"
        />
      )}
    </div>
  );
}

export function SearchableModelSelect({
  ariaLabel,
  tier,
  tierLabels,
  models,
  selectedId,
  missingId,
  providerNameOf,
  authHintOf,
  disabled = false,
  onSelect,
}: SearchableModelSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [prevDisabled, setPrevDisabled] = useState(disabled);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listboxId = useId();
  if (disabled !== prevDisabled) {
    setPrevDisabled(disabled);
    if (disabled && open) {
      setOpen(false);
      setQuery('');
      setActiveIndex(0);
    }
  }
  const isOpen = open && !disabled;

  const selectedModel =
    selectedId !== null
      ? models.find((model) => model.id === selectedId)
      : undefined;

  const triggerLabel = missingId
    ? `不可用 · ${missingId}`
    : selectedModel
      ? (() => {
          const base = formatModelOptionLabel(
            selectedModel,
            providerNameOf(selectedModel),
          );
          const hint = authHintOf(selectedModel);
          return hint ? `${base}（${hint}）` : base;
        })()
      : AUTO_LABEL;

  const triggerValue = missingId
    ? 'missing'
    : selectedModel
      ? `model:${selectedModel.id}`
      : '';

  const { groups, flatOptions, showAutoOption } = useMemo(() => {
    const showAuto = matchesModelKeywords(query, [AUTO_LABEL]);
    const builtGroups: SearchableOptionGroup[] = [];
    const orderedOptions: SearchableOption[] = [];

    if (showAuto) {
      orderedOptions.push({
        key: '__auto__',
        modelId: null,
        label: AUTO_LABEL,
      });
    }

    const tierOrder = [tier, ...MODEL_TIERS.filter((group) => group !== tier)];
    for (const group of tierOrder) {
      const entries = models.filter((model) => {
        if (model.tier !== group) return false;
        const providerName = providerNameOf(model);
        return matchesModelKeywords(query, [
          model.displayName,
          model.modelId,
          model.id,
          providerName,
        ]);
      });
      if (entries.length === 0) continue;
      const options: SearchableOption[] = entries.map((model) => {
        const providerName = providerNameOf(model);
        const baseLabel = formatModelOptionLabel(model, providerName);
        const hint = authHintOf(model);
        return {
          key: model.id,
          modelId: model.id,
          label: hint ? `${baseLabel}（${hint}）` : baseLabel,
          ...(model.modelId !== model.displayName
            ? { sublabel: model.modelId }
            : {}),
        };
      });
      builtGroups.push({
        key: group,
        label:
          group === tier ? `★ ${tierLabels[group]} · 同档` : tierLabels[group],
        options,
      });
      orderedOptions.push(...options);
    }

    return {
      groups: builtGroups,
      flatOptions: orderedOptions,
      showAutoOption: showAuto,
    };
  }, [authHintOf, models, providerNameOf, query, tier, tierLabels]);

  const clampedActiveIndex =
    flatOptions.length > 0
      ? Math.min(Math.max(activeIndex, 0), flatOptions.length - 1)
      : -1;
  const activeOption =
    clampedActiveIndex >= 0 ? flatOptions[clampedActiveIndex] : undefined;

  function optionDomId(key: string): string {
    return `${listboxId}-opt-${key}`;
  }

  function closeMenu(restoreFocus = false) {
    setOpen(false);
    setQuery('');
    setActiveIndex(0);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }

  function openMenu() {
    if (disabled) return;
    setQuery('');
    const orderedIds: (string | null)[] = [null];
    for (const group of [
      tier,
      ...MODEL_TIERS.filter((item) => item !== tier),
    ]) {
      for (const model of models) {
        if (model.tier === group) orderedIds.push(model.id);
      }
    }
    const targetIdx = missingId ? 0 : orderedIds.indexOf(selectedId ?? null);
    setActiveIndex(targetIdx >= 0 ? targetIdx : 0);
    setOpen(true);
  }

  function commitSelection(modelId: string | null) {
    closeMenu(true);
    onSelect(modelId);
  }

  useEffect(() => {
    if (!isOpen) return;
    searchInputRef.current?.focus();
    const handlePointerDown = (event: PointerEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setOpen(false);
        setQuery('');
        setActiveIndex(0);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !activeOption) return;
    const element = document.getElementById(
      `${listboxId}-opt-${activeOption.key}`,
    );
    if (element && typeof element.scrollIntoView === 'function') {
      element.scrollIntoView({ block: 'nearest' });
    }
  }, [activeOption, isOpen, listboxId]);

  function handleContainerBlur(event: FocusEvent<HTMLDivElement>) {
    if (
      isOpen &&
      !containerRef.current?.contains(event.relatedTarget as Node | null)
    ) {
      closeMenu(false);
    }
  }

  function handleTriggerKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen) openMenu();
    }
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (flatOptions.length > 0) {
        setActiveIndex((prev) => (prev + 1) % flatOptions.length);
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (flatOptions.length > 0) {
        setActiveIndex(
          (prev) => (prev - 1 + flatOptions.length) % flatOptions.length,
        );
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (activeOption) {
        commitSelection(activeOption.modelId);
      }
    }
  }

  const indexByKey = new Map(
    flatOptions.map((option, index) => [option.key, index]),
  );

  return (
    <div
      ref={containerRef}
      onBlur={handleContainerBlur}
      className="relative min-w-0"
    >
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        data-value={triggerValue}
        onClick={() => (isOpen ? closeMenu(false) : openMenu())}
        onKeyDown={handleTriggerKeyDown}
        className="flex w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-2 text-left text-sm hover:border-[var(--qiandu-accent)]/60 disabled:opacity-60"
      >
        <span className="min-w-0 flex-1 truncate">{triggerLabel}</span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 text-[var(--qiandu-muted)] transition-transform ${
            isOpen ? 'rotate-180' : ''
          }`}
          aria-hidden="true"
        />
      </button>

      {isOpen && (
        <div
          onMouseDown={(event) => {
            if (event.target !== searchInputRef.current) {
              event.preventDefault();
            }
          }}
          className="absolute left-0 right-0 z-30 mt-1 min-w-[16rem] overflow-hidden rounded-lg border border-[var(--qiandu-border)] bg-[var(--qiandu-paper)] shadow-lg"
        >
          <div className="border-b border-[var(--qiandu-border)] p-2">
            <input
              ref={searchInputRef}
              type="search"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={true}
              aria-controls={listboxId}
              aria-activedescendant={
                activeOption ? optionDomId(activeOption.key) : undefined
              }
              aria-label={`搜索${ariaLabel}`}
              placeholder="搜索模型名、ID 或接入点..."
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={handleSearchKeyDown}
              className="w-full rounded border border-[var(--qiandu-border)] bg-[var(--qiandu-surface)] px-2 py-1 text-xs focus:border-[var(--qiandu-accent)] focus:outline-none"
            />
          </div>
          <div
            id={listboxId}
            role="listbox"
            aria-label={`${ariaLabel}候选项`}
            className="max-h-72 overflow-y-auto py-1"
          >
            {showAutoOption && (
              <SearchableOptionRow
                id={optionDomId('__auto__')}
                option={{
                  key: '__auto__',
                  modelId: null,
                  label: AUTO_LABEL,
                }}
                isActive={
                  (indexByKey.get('__auto__') ?? -1) === clampedActiveIndex
                }
                isSelected={!missingId && selectedId === null}
                onHover={() => {
                  const idx = indexByKey.get('__auto__') ?? -1;
                  if (idx >= 0) setActiveIndex(idx);
                }}
                onSelect={commitSelection}
              />
            )}
            {groups.map((group) => (
              <div
                key={group.key}
                role="group"
                aria-label={group.label}
                className="pt-1"
              >
                <div
                  data-group-label="true"
                  className="px-3 py-1 text-[10px] font-medium text-[var(--qiandu-muted)]"
                >
                  {group.label}
                </div>
                {group.options.map((option) => {
                  const idx = indexByKey.get(option.key) ?? -1;
                  return (
                    <SearchableOptionRow
                      key={option.key}
                      id={optionDomId(option.key)}
                      option={option}
                      isActive={idx === clampedActiveIndex}
                      isSelected={!missingId && option.modelId === selectedId}
                      onHover={() => {
                        if (idx >= 0) setActiveIndex(idx);
                      }}
                      onSelect={commitSelection}
                    />
                  );
                })}
              </div>
            ))}
            {flatOptions.length === 0 && (
              <p
                role="status"
                className="px-3 py-2 text-xs text-[var(--qiandu-muted)]"
              >
                没有匹配的模型
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

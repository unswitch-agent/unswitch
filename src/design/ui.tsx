import clsx, { type ClassValue } from "clsx";
import { Check, ChevronDown, Eye, EyeOff, LoaderCircle, X } from "lucide-react";
import { Dialog, DropdownMenu, RadioGroup, Switch as RSwitch, Tabs as RTabs, Tooltip } from "radix-ui";
import {
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
  createContext,
  forwardRef,
  useContext,
  useId,
  useRef,
  useState,
} from "react";
import { useT } from "@/lib/i18n";
import { type ScreenItem, useScreenPart } from "@/lib/screenParts";

export const cn = (...v: ClassValue[]) => clsx(v);

// ---------- Buttons ----------

export type ButtonVariant = "primary" | "secondary" | "ghost" | "soft" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

/** Shared button class builder, also reused for Link and anchor buttons. */
export function buttonClass({
  variant = "secondary",
  size = "md",
  block,
  className,
}: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  block?: boolean;
  className?: string;
} = {}): string {
  return cn(
    `btn btn-${variant} btn-${size}`,
    block && "w-full",
    className,
  );
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
  block?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", loading, icon, block, className, children, disabled, type = "button", ...rest },
  ref,
) {
  return (
    <button ref={ref} type={type} disabled={disabled || loading} className={buttonClass({ variant, size, block, className })} {...rest}>
      {loading ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : icon}
      {children}
    </button>
  );
});

export interface LinkButtonProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  block?: boolean;
}

/** Anchor styled identically to `<Button />`, replacing duplicated LINK_BUTTON strings across pages. */
export const LinkButton = forwardRef<HTMLAnchorElement, LinkButtonProps>(function LinkButton(
  { variant = "secondary", size = "md", block, className, children, ...rest },
  ref,
) {
  return (
    <a ref={ref} className={buttonClass({ variant, size, block, className })} {...rest}>
      {children}
    </a>
  );
});

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  size?: "sm" | "md" | "lg";
  tip?: boolean;
  active?: boolean;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, size = "md", tip = true, active, className, children, type = "button", ...rest },
  ref,
) {
  const button = (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-lg text-ink-2 transition-colors duration-150 hover:bg-hover hover:text-ink active:bg-pressed disabled:opacity-40",
        size === "sm" && "size-8",
        size === "md" && "size-9 pointer-coarse:size-10",
        size === "lg" && "size-11",
        active && "bg-hover text-ink",
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
  return tip ? <Tip label={label}>{button}</Tip> : button;
});

export function Spinner({ className }: { className?: string }) {
  return <LoaderCircle className={cn("size-4 animate-spin text-ink-3", className)} aria-hidden />;
}

// ---------- Tooltip ----------

export function Tip({ label, children, side = "bottom" }: { label: ReactNode; children: ReactNode; side?: "top" | "bottom" | "left" | "right" }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side={side}
          sideOffset={6}
          className="float-tip z-[80] max-w-64 animate-pop rounded-lg bg-ink px-2.5 py-1.5 text-xs font-medium text-surface shadow-float"
        >
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

// ---------- Status ----------

export type Tone = "ok" | "warn" | "bad" | "neutral" | "accent";

const TONE: Record<Tone, string> = {
  ok: "bg-ok-soft text-ok",
  warn: "bg-warn-soft text-warn",
  bad: "bg-bad-soft text-bad",
  neutral: "bg-sunken text-ink-2",
  accent: "bg-accent-soft text-accent",
};
const DOT: Record<Tone, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  bad: "bg-bad",
  neutral: "bg-ink-3",
  accent: "bg-accent",
};

export function StatusPill({ tone = "neutral", children, dot = true, className }: { tone?: Tone; children: ReactNode; dot?: boolean; className?: string }) {
  return (
    <span className={cn("inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap", TONE[tone], className)}>
      {dot && <span className={cn("size-1.5 rounded-full", DOT[tone])} aria-hidden />}
      {children}
    </span>
  );
}

export function Dot({ tone = "neutral", pulse, className }: { tone?: Tone; pulse?: boolean; className?: string }) {
  return <span aria-hidden className={cn("inline-block size-2 rounded-full", DOT[tone], pulse && "animate-breathe", className)} />;
}

// ---------- Surfaces ----------

export function Card({ className, children, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn("rounded-2xl bg-surface", className)} {...rest}>
      {children}
    </div>
  );
}

/** A line straight on the page that folds out into a sheet. While open it has the plain class `bg-surface`, because ground.css gives words their colors by it. A variant of the class doesn't count. */
export function FoldOut({ title, open: wanted, className, children }: { title: ReactNode; open: boolean; className?: string; children: ReactNode }) {
  const [open, setOpen] = useState(wanted);
  const [last, setLast] = useState(wanted);
  if (last !== wanted) {
    setLast(wanted);
    setOpen(wanted);
  }
  return (
    <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className={cn(open && "w-full rounded-2xl bg-surface p-4", className)}>
      <summary className="cursor-pointer py-1 text-sm font-medium text-ink">{title}</summary>
      {children}
    </details>
  );
}

export function Notice({ tone = "neutral", icon, title, children, action, className }: { tone?: Tone; icon?: ReactNode; title?: ReactNode; children?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div
      role={tone === "bad" ? "alert" : undefined}
      className={cn("flex items-start gap-3 rounded-xl px-3.5 py-3 text-sm", TONE[tone], className)}
    >
      {icon && <span className="mt-0.5 shrink-0">{icon}</span>}
      <div className="min-w-0 flex-1">
        {title && <p className="font-semibold">{title}</p>}
        {children && <div className={cn("text-ink-2", title && "mt-0.5")}>{children}</div>}
      </div>
      {action}
    </div>
  );
}

// ---------- Form controls ----------

export function Field({ label, hint, error, children, htmlFor }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; children: ReactNode; htmlFor?: string }) {
  const describedById = htmlFor ? `${htmlFor}-desc` : undefined;
  return (
    <div className="space-y-1.5">
      <label htmlFor={htmlFor} className="block text-sm font-medium text-ink">
        {label}
      </label>
      {children}
      {error ? (
        <p id={describedById} role="alert" className="text-[0.875rem] text-bad">
          {error}
        </p>
      ) : hint ? (
        <p id={describedById} className="text-[0.875rem] text-ink-3">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export const TextInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function TextInput({ className, ...rest }, ref) {
  return <input ref={ref} className={cn("input h-11", className)} {...rest} />;
});

/** Monospace secret / API key input with a built-in visibility toggle. */
export const SecretInput = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, "type">>(function SecretInput({ className, ...rest }, ref) {
  const t = useT();
  const [show, setShow] = useState(false);
  return (
    <div className="relative">
      <TextInput ref={ref} type={show ? "text" : "password"} autoComplete="off" spellCheck={false} className={cn("pr-12 font-mono text-sm", className)} {...rest} />
      <IconButton label={show ? t("common.hideKey") : t("common.showKey")} tip={false} className="absolute top-1 right-1" onClick={() => setShow((v) => !v)}>
        {show ? <EyeOff className="size-4.5" /> : <Eye className="size-4.5" />}
      </IconButton>
    </div>
  );
});

export const TextArea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function TextArea({ className, ...rest }, ref) {
  return <textarea ref={ref} className={cn("input min-h-24 resize-y py-2.5 leading-relaxed", className)} {...rest} />;
});

export function Select({
  id,
  value,
  onChange,
  children,
  disabled,
  className,
  "aria-label": ariaLabel,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}) {
  return (
    <div className={cn("relative", className)}>
      <select
        id={id}
        value={value}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(e) => onChange(e.target.value)}
        className="input h-11 appearance-none pr-10"
      >
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute top-1/2 right-3.5 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
    </div>
  );
}

/** Single selectable radio card item used inside a Radix `RadioGroup.Root`. */
export function RadioCard({ value, title, badge, description, className }: { value: string; title: ReactNode; badge?: ReactNode; description?: ReactNode; className?: string }) {
  return (
    <RadioGroup.Item
      value={value}
      className={cn(
        "group flex w-full items-start gap-3 rounded-xl border border-transparent bg-surface px-4 py-3.5 text-left transition-colors hover:border-line-strong data-[state=checked]:border-accent data-[state=checked]:bg-accent-soft",
        className,
      )}
    >
      <span className="mt-1 grid size-4 shrink-0 place-items-center rounded-full border border-line-strong group-data-[state=checked]:border-accent" aria-hidden>
        <span className="size-2 rounded-full bg-accent opacity-0 group-data-[state=checked]:opacity-100" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="ui-label text-ink">{title}</span>
          {badge}
        </span>
        {description && <span className="mt-0.5 block ui-hint text-ink-3">{description}</span>}
      </span>
    </RadioGroup.Item>
  );
}

export function Switch({ checked, onChange, label, disabled, id }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; id?: string }) {
  return (
    <RSwitch.Root
      id={id}
      checked={checked}
      onCheckedChange={onChange}
      disabled={disabled}
      aria-label={label}
      className="relative h-6 w-11 shrink-0 rounded-md border-2 border-ink-3 transition-colors duration-200 data-[state=checked]:border-tile-accent data-[state=checked]:bg-tile-accent disabled:opacity-50"
    >
      <RSwitch.Thumb className="block size-3.5 translate-x-[0.1875rem] rounded-[1px] bg-ink-3 transition-transform duration-200 data-[state=checked]:translate-x-[1.4375rem] data-[state=checked]:bg-white" />
    </RSwitch.Root>
  );
}

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

export function Segmented<T extends string>({ value, onChange, options, label, className, disabled }: { value: T; onChange: (v: T) => void; options: SegmentOption<T>[]; label: string; className?: string; disabled?: boolean }) {
  return (
    <RadioGroup.Root
      value={value}
      onValueChange={(v) => onChange(v as T)}
      aria-label={label}
      disabled={disabled}
      className={cn("flex max-w-full flex-wrap gap-px rounded-md bg-sunken sm:grid sm:auto-cols-fr sm:grid-flow-col", className)}
    >
      {options.map((o) => (
        <RadioGroup.Item
          key={o.value}
          value={o.value}
          className="min-h-10 flex-auto rounded-md px-2.5 py-1.5 text-center text-sm leading-snug font-medium text-ink-2 transition-colors not-data-[state=checked]:hover:text-ink data-[state=checked]:bg-tile-accent data-[state=checked]:text-white disabled:cursor-not-allowed disabled:opacity-50 sm:min-w-0 sm:px-3 sm:whitespace-nowrap"
        >
          {o.label}
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}

export function Choices<T extends string>({ value, onChange, options, label, disabled, compact }: { value: T; onChange: (v: T) => void; options: SegmentOption<T>[]; label: string; disabled?: boolean; compact?: boolean }) {
  return (
    <RadioGroup.Root value={value} onValueChange={(v) => onChange(v as T)} aria-label={label} disabled={disabled} className="divide-y divide-line overflow-hidden rounded-xl bg-surface">
      {options.map((o) => (
        <RadioGroup.Item
          key={o.value}
          value={o.value}
          className={cn(
            "group flex w-full gap-3 px-4 text-left transition-colors hover:bg-sunken/60 disabled:cursor-not-allowed disabled:opacity-60 data-[state=checked]:bg-accent-soft/50",
            o.hint ? "items-start" : "items-center",
            compact ? "min-h-11 py-2 pointer-coarse:min-h-[44px]" : "min-h-14 py-3",
          )}
        >
          <span className={cn("grid size-4.5 shrink-0 place-items-center rounded-full border border-line-strong bg-surface group-data-[state=checked]:border-accent", o.hint && "mt-0.5")} aria-hidden>
            <span className="size-2.5 rounded-full bg-accent opacity-0 group-data-[state=checked]:opacity-100" />
          </span>
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <span className="block ui-label text-ink">{o.label}</span>
            {o.hint && <span className="mt-0.5 block ui-hint text-ink-3">{o.hint}</span>}
          </span>
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}

export function Checkbox({ checked, onChange, children, disabled }: { disabled?: boolean; checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  const id = useId();
  return (
    <label htmlFor={id} className="inline-flex items-center gap-2 text-[0.875rem] text-ink-2 select-none">
      <span className={cn("relative grid size-4.5 shrink-0 place-items-center rounded-md border transition-colors focus-within:ring-2 focus-within:ring-accent focus-within:ring-offset-1 focus-within:ring-offset-surface", checked ? "border-accent bg-accent text-accent-ink" : "border-line-strong bg-surface")}>
        <input id={id} type="checkbox" disabled={disabled} checked={checked} onChange={(e) => onChange(e.target.checked)} className="absolute inset-0 cursor-pointer opacity-0" />
        {checked && <Check className="size-3" strokeWidth={3} aria-hidden />}
      </span>
      {children}
    </label>
  );
}

// ---------- Dialog ----------

/**
 * What voice mode may do with the switches and choices in here. `hands`: nothing, because a permission or a secret is among
 * them. On pages that hold settings, `free` and `ask` open them to voice, where `ask` has the assistant wait for a Yes.
 */
export type VoiceUse = "hands" | "ask" | "free";
export const voiceUse = (use: VoiceUse | undefined) => use === "hands" ? { "data-hands": "" } : use ? { "data-voice-ok": use } : {};

/** Controlled dialogs opened from a keyboard shortcut or menu have no Radix trigger. */
export function useDialogFocus() {
  const opener = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus() {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    },
    onCloseAutoFocus(event: Event) {
      const target = opener.current;
      opener.current = null;
      if (!target?.isConnected || target === document.body) return;
      event.preventDefault();
      target.focus({ preventScroll: true });
    },
  };
}

/** The bar of voice mode stays in use while a window is open, so a press on it doesn't close the window. */
const onVoiceBar = (event: { target: EventTarget | null }) => event.target instanceof Element && !!event.target.closest("[data-voice-bar]");

/** Lets voice close the window it is in, and keeps what is behind the window out of its reach. */
function WindowOver({ onClose }: { onClose: () => void }) {
  const mark = useRef<HTMLSpanElement>(null);
  useScreenPart({ root: () => mark.current?.parentElement, over: true, acts: { close: () => { onClose(); return "done"; } } });
  return <span ref={mark} hidden />;
}

export function Modal({
  open,
  onOpenChange,
  trigger,
  title,
  description,
  scrollDescription,
  children,
  footer,
  size = "md",
  hideTitle,
  voice,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger?: ReactNode;
  title: string;
  description?: ReactNode;
  /** Keep longer descriptions in the scroll area when the keyboard reduces dialog height. */
  scrollDescription?: boolean;
  children?: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg";
  hideTitle?: boolean;
  voice?: VoiceUse;
}) {
  const t = useT();
  const focus = useDialogFocus();
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      {trigger && <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>}
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 animate-fade bg-scrim" />
        <Dialog.Content
          {...(!trigger && focus)}
          {...voiceUse(voice)}
          {...(!description ? { "aria-describedby": undefined } : {})}
          onInteractOutside={event => { if (onVoiceBar(event)) event.preventDefault(); }}
          className={cn(
            "dialog-card fixed z-50 flex max-h-[calc(92dvh-var(--voice-bar,0px))] w-full flex-col bg-bg shadow-overlay outline-none",
            "inset-x-0 bottom-(--voice-bar,0px) animate-sheet",
            "sm:inset-auto sm:top-[calc(50%-var(--voice-bar,0px)/2)] sm:left-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 sm:animate-pop sm:rounded-xl dark:sm:border dark:sm:border-line",
            size === "sm" && "sm:max-w-md",
            size === "md" && "sm:max-w-lg",
            size === "lg" && "sm:max-w-2xl",
          )}
        >
          <WindowOver onClose={() => onOpenChange(false)} />
          <div className={cn("flex items-start gap-4 px-6 pt-6 pr-14", children === undefined && !footer && !scrollDescription && "pb-6", hideTitle && "sr-only")}>
            <div className="min-w-0 flex-1">
              <Dialog.Title className="font-display text-3xl leading-tight text-ink [overflow-wrap:anywhere]">{title}</Dialog.Title>
              {description && !scrollDescription && <Dialog.Description className="mt-1.5 text-sm text-ink-2">{description}</Dialog.Description>}
            </div>
          </div>
          <Dialog.Close asChild>
            <IconButton label={t("common.close")} tip={false} className="absolute top-4 right-4">
              <X className="size-4.5" />
            </IconButton>
          </Dialog.Close>
          {(children !== undefined || scrollDescription) && (
            <div className="relative min-h-0 flex-1 overflow-y-auto px-6 py-5">
              {scrollDescription && description && <Dialog.Description className="mb-4 text-sm text-ink-2">{description}</Dialog.Description>}
              {children}
            </div>
          )}
          {footer && <div className={cn("safe-b flex flex-wrap items-center justify-end gap-2 px-6 [--safe-b:1rem]", children !== undefined || scrollDescription ? "border-t border-line pt-4" : "pt-6")}>{footer}</div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

// ---------- Menus ----------

export function Menu({
  trigger,
  children,
  align = "start",
  side = "bottom",
  contentClassName,
  open,
  onOpenChange,
}: {
  trigger: ReactNode;
  children: ReactNode;
  align?: "start" | "end" | "center";
  side?: "top" | "bottom";
  contentClassName?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  return (
    <DropdownMenu.Root open={open} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align={align}
          side={side}
          sideOffset={6}
          collisionPadding={12}
          className={cn(
            "float-plate z-[70] max-h-[min(var(--radix-dropdown-menu-content-available-height,28rem),28rem)] min-w-52 max-w-[min(var(--radix-dropdown-menu-content-available-width,calc(100vw_-_1.5rem)),calc(100vw_-_1.5rem))] animate-pop overflow-y-auto overscroll-contain rounded-xl border border-line bg-raised p-1 shadow-float outline-none",
            contentClassName,
          )}
        >
          {children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function MenuItem({ icon, children, onSelect, danger, hint, checked, disabled }: { icon?: ReactNode; children: ReactNode; onSelect?: () => void; danger?: boolean; hint?: ReactNode; checked?: boolean; disabled?: boolean }) {
  return (
    <DropdownMenu.Item
      disabled={disabled}
      onSelect={onSelect}
      data-checked={checked ? "" : undefined}
      className={cn(
        "flex min-h-10 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm outline-none select-none data-[disabled]:opacity-45 data-[highlighted]:bg-hover",
        danger ? "text-bad" : "text-ink",
      )}
    >
      {icon && <span className={cn("shrink-0", danger ? "text-bad" : "text-ink-3")}>{icon}</span>}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{children}</span>
        {hint && <span className="block text-xs text-ink-3">{hint}</span>}
      </span>
      {checked && <Check className="size-4 shrink-0 text-accent" aria-hidden />}
    </DropdownMenu.Item>
  );
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <DropdownMenu.Label className="shrink-0 px-2.5 pt-2 pb-1 text-xs font-medium text-ink-3">{children}</DropdownMenu.Label>;
}

export function MenuSeparator() {
  return <DropdownMenu.Separator className="mx-1 my-1.5 h-px shrink-0 bg-line" />;
}

export function MenuRadioGroup({
  value,
  onValueChange,
  className,
  children,
  "aria-label": ariaLabel,
}: {
  value: string;
  onValueChange: (v: string) => void;
  className?: string;
  children: ReactNode;
  "aria-label"?: string;
}) {
  return (
    <DropdownMenu.RadioGroup value={value} onValueChange={onValueChange} aria-label={ariaLabel} className={className}>
      {children}
    </DropdownMenu.RadioGroup>
  );
}

export function MenuRadioItem({
  value,
  onSelect,
  className,
  children,
}: {
  value: string;
  onSelect?: (event: Event) => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <DropdownMenu.RadioItem
      value={value}
      onSelect={onSelect}
      className={cn(
        "cursor-pointer outline-none select-none data-[disabled]:opacity-45",
        className,
      )}
    >
      {children}
    </DropdownMenu.RadioItem>
  );
}

// ---------- Tabs ----------

/** A tab that opens slides into view. Only its own row moves, not the page. */
const intoView = (tab: HTMLElement | null) => {
  const row = tab?.parentElement;
  if (tab && row) row.scrollLeft = tab.offsetLeft - (row.clientWidth - tab.offsetWidth) / 2;
};

export function Tabs<T extends string>({ value, onChange, tabs, children, label }: { value: T; onChange: (v: T) => void; tabs: { value: T; label: string; count?: number }[]; children: ReactNode; label: string }) {
  return (
    <RTabs.Root value={value} onValueChange={(v) => onChange(v as T)}>
      <RTabs.List aria-label={label} className="pivot no-scrollbar">
        {tabs.map((tab) => (
          <RTabs.Trigger key={tab.value} value={tab.value} ref={tab.value === value ? intoView : undefined}>
            {tab.label}
            {typeof tab.count === "number" && <span className="ml-1.5 text-sm tracking-normal text-ink-3">{tab.count}</span>}
          </RTabs.Trigger>
        ))}
      </RTabs.List>
      {children}
    </RTabs.Root>
  );
}

export const TabPanel = ({ value, children, className }: { value: string; children: ReactNode; className?: string }) => (
  <RTabs.Content value={value} className={cn("pt-6 outline-none", className)}>
    {children}
  </RTabs.Content>
);

// ---------- Page scaffolding ----------

/** The frame every page shares: the same canvas, and a title that starts in the same corner. `named` keeps a title the person wrote as they wrote it. */
/** True inside a tab. Its name is above the page already, so the page keeps its title for assistive technology only. */
export const TabContext = createContext(false);

const linksIn = (page: Element | null): ScreenItem[] => [...page?.querySelectorAll<HTMLAnchorElement>('a[href^="/"]:not([href^="/api"], [target], [download])') ?? []]
  .map(link => ({ words: [link.getAttribute("aria-label") ?? link.textContent], open: () => link.click() }));

export function Page({ title, named, back, description, brief, actions, foot, wide, held, children }: { title: string; named?: boolean; /** The description is one short line, so the buttons can stand beside it. */ brief?: boolean; /** Uses the whole window, for tiles and boards. */ wide?: boolean; /** What is on it stays in view, and a picture behind it moves it as it scrolls (src/features/scene). */ held?: boolean; back?: ReactNode; description?: ReactNode; actions?: ReactNode; foot?: ReactNode; children: ReactNode }) {
  const inTab = useContext(TabContext);
  const page = useRef<HTMLDivElement>(null);
  // A link inside the app only opens a page, so every one of them can be opened by its name.
  useScreenPart({ root: () => page.current, places: () => linksIn(page.current) });
  const content = (
    <>
      {inTab && <h1 className="sr-only">{title}</h1>}
      {(!inTab || back || description || actions) && (
        <header className="page-head" data-brief={brief || undefined} data-depth="0.06">
          <div>
            {back && <div className="page-back">{back}</div>}
            {!inTab && <h1 className={cn("page-title", !named && "page-name")}>{title}</h1>}
            {description && <p className="page-lead">{description}</p>}
          </div>
          {actions && <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className="page-body" data-depth="0.12">{children}</div>
    </>
  );
  const below = foot && <div className="page-foot"><div>{foot}</div></div>;
  return (
    <div ref={page} className="page" data-wide={wide || undefined} data-held={held || undefined}>
      <div className="page-scroll">
        {held
          ? <><div className="page-hold"><div className="page-view"><div className="page-held">{content}</div></div>{below}</div><div key="length" className="page-length" aria-hidden /></>
          : <>{content}{below}</>}
      </div>
    </div>
  );
}

export function SectionTitle({ children, hint, action }: { children: ReactNode; hint?: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0 flex-1 basis-52">
        <h2 className="ui-heading text-ink">{children}</h2>
        {hint && <p className="mt-0.5 ui-hint text-ink-3">{hint}</p>}
      </div>
      {action}
    </div>
  );
}

export function SettingRow({ title, description, children, stack }: { title: ReactNode; description?: ReactNode; children?: ReactNode; stack?: boolean }) {
  return (
    <div className={cn("flex gap-x-6 gap-y-3 px-4 py-4 sm:px-5", stack ? "flex-col" : "flex-wrap items-center justify-between")}>
      <div className={cn("min-w-0", !stack && "flex-1 basis-56")}>
        <p className="ui-label row-title">{title}</p>
        {description && <p className="mt-0.5 ui-hint text-ink-3">{description}</p>}
      </div>
      {children && <div className={cn("min-w-0 max-w-full shrink-0 max-sm:[&_.btn]:h-auto max-sm:[&_.btn]:min-h-10 max-sm:[&_.btn]:shrink max-sm:[&_.btn]:whitespace-normal", stack && "w-full")}>{children}</div>}
    </div>
  );
}

export function EmptyState({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-start rounded-xl bg-surface px-6 py-8">
      {icon && <div className="mb-6 grid size-11 place-items-center bg-tile-accent text-white">{icon}</div>}
      <p className="font-display text-2xl text-ink">{title}</p>
      {children && <p className="mt-1.5 max-w-sm text-sm text-ink-3">{children}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded-md border border-line bg-sunken px-1.5 py-0.5 font-sans text-[0.75rem] font-medium text-ink-3">{children}</kbd>;
}

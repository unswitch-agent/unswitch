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
  forwardRef,
  useId,
  useRef,
  useState,
} from "react";
import { useT } from "@/lib/i18n";

export const cn = (...v: ClassValue[]) => clsx(v);

// ---------- Buttons ----------

export type ButtonVariant = "primary" | "secondary" | "ghost" | "soft" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

const VARIANT: Record<ButtonVariant, string> = {
  primary: "btn-primary",
  secondary: "bg-surface text-ink border border-line-strong hover:bg-hover active:bg-pressed",
  ghost: "text-ink-2 hover:bg-hover hover:text-ink active:bg-pressed",
  soft: "bg-accent-soft text-accent hover:brightness-[0.97] dark:hover:brightness-125",
  danger: "bg-surface text-bad border border-line-strong hover:bg-bad-soft",
};
const SIZE: Record<ButtonSize, string> = {
  sm: "h-8 pointer-coarse:min-h-[44px] px-3 text-[0.8125rem] gap-1.5 rounded-lg",
  md: "h-10 pointer-coarse:min-h-[44px] px-4 text-sm gap-2 rounded-xl",
  lg: "h-12 px-5 text-[0.9375rem] gap-2 rounded-xl",
};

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
    "inline-flex shrink-0 items-center justify-center font-semibold whitespace-nowrap transition-[background,opacity,filter] duration-150 select-none disabled:opacity-50",
    VARIANT[variant],
    SIZE[size],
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
          className="z-[80] max-w-64 animate-pop rounded-lg bg-ink px-2.5 py-1.5 text-xs font-medium text-surface shadow-float"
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
    <span className={cn("inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap", TONE[tone], className)}>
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
    <div className={cn("rounded-2xl border border-line bg-surface", className)} {...rest}>
      {children}
    </div>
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
        <p id={describedById} role="alert" className="text-[0.8125rem] text-bad">
          {error}
        </p>
      ) : hint ? (
        <p id={describedById} className="text-[0.8125rem] text-ink-3">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

const INPUT =
  "w-full rounded-xl border border-line-strong bg-surface px-3.5 text-[0.9375rem] text-ink placeholder:text-ink-3 transition-colors hover:border-ink-3 focus:border-accent focus:outline-2 focus:outline-offset-0 focus:outline-accent/30";

export const TextInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function TextInput({ className, ...rest }, ref) {
  return <input ref={ref} className={cn(INPUT, "h-11", className)} {...rest} />;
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
  return <textarea ref={ref} className={cn(INPUT, "min-h-24 resize-y py-2.5 leading-relaxed", className)} {...rest} />;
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
        className="h-11 w-full appearance-none rounded-xl border border-line-strong bg-surface pr-10 pl-3.5 text-[0.9375rem] text-ink transition-colors hover:border-ink-3 focus:border-accent focus:outline-2 focus:outline-offset-0 focus:outline-accent/30 disabled:opacity-50"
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
        "group flex w-full items-start gap-3 rounded-2xl border border-line bg-surface px-4 py-3.5 text-left transition-colors hover:border-line-strong data-[state=checked]:border-accent data-[state=checked]:bg-accent-soft",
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
      className="relative h-6 w-10.5 shrink-0 rounded-full bg-line-strong transition-colors duration-200 data-[state=checked]:bg-accent disabled:opacity-50"
    >
      <RSwitch.Thumb className="block size-5 translate-x-0.5 rounded-full bg-white shadow-soft transition-transform duration-200 data-[state=checked]:translate-x-5" />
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
      className={cn("flex max-w-full flex-wrap gap-1 rounded-xl bg-sunken p-1 sm:grid sm:auto-cols-fr sm:grid-flow-col", className)}
    >
      {options.map((o) => (
        <RadioGroup.Item
          key={o.value}
          value={o.value}
          className="min-h-10 flex-auto rounded-lg px-2.5 py-1.5 text-center text-sm leading-snug font-medium text-ink-2 transition-colors data-[state=checked]:bg-surface data-[state=checked]:text-ink data-[state=checked]:shadow-soft hover:text-ink disabled:cursor-not-allowed disabled:opacity-50 sm:min-w-0 sm:px-3 sm:whitespace-nowrap"
        >
          {o.label}
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}

export function Choices<T extends string>({ value, onChange, options, label, disabled, compact }: { value: T; onChange: (v: T) => void; options: SegmentOption<T>[]; label: string; disabled?: boolean; compact?: boolean }) {
  return (
    <RadioGroup.Root value={value} onValueChange={(v) => onChange(v as T)} aria-label={label} disabled={disabled} className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface">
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
    <label htmlFor={id} className="inline-flex items-center gap-2 text-[0.8125rem] text-ink-2 select-none">
      <span className={cn("relative grid size-4.5 shrink-0 place-items-center rounded-md border transition-colors focus-within:ring-2 focus-within:ring-accent focus-within:ring-offset-1 focus-within:ring-offset-surface", checked ? "border-accent bg-accent text-accent-ink" : "border-line-strong bg-surface")}>
        <input id={id} type="checkbox" disabled={disabled} checked={checked} onChange={(e) => onChange(e.target.checked)} className="absolute inset-0 cursor-pointer opacity-0" />
        {checked && <Check className="size-3" strokeWidth={3} aria-hidden />}
      </span>
      {children}
    </label>
  );
}

// ---------- Dialog ----------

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
}) {
  const t = useT();
  const focus = useDialogFocus();
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      {trigger && <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>}
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 animate-fade bg-scrim backdrop-blur-[2px]" />
        <Dialog.Content
          {...(!trigger && focus)}
          {...(!description ? { "aria-describedby": undefined } : {})}
          className={cn(
            "fixed z-50 flex max-h-[92dvh] w-full flex-col bg-raised shadow-overlay outline-none",
            "inset-x-0 bottom-0 animate-sheet rounded-t-3xl",
            "sm:inset-auto sm:top-1/2 sm:left-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 sm:animate-pop sm:rounded-3xl sm:border sm:border-line",
            size === "sm" && "sm:max-w-md",
            size === "md" && "sm:max-w-lg",
            size === "lg" && "sm:max-w-2xl",
          )}
        >
          <div className={cn("flex items-start gap-4 px-6 pt-6 pr-14", hideTitle && "sr-only")}>
            <div className="min-w-0 flex-1">
              <Dialog.Title className="font-display text-[1.3125rem] leading-tight text-ink">{title}</Dialog.Title>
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
          {footer && <div className="safe-b flex flex-wrap items-center justify-end gap-2 border-t border-line px-6 py-4">{footer}</div>}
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
            "z-[70] max-h-[min(var(--radix-dropdown-menu-content-available-height,28rem),28rem)] min-w-52 max-w-[min(var(--radix-dropdown-menu-content-available-width,calc(100vw_-_1.5rem)),calc(100vw_-_1.5rem))] animate-pop overflow-y-auto overscroll-contain rounded-2xl border border-line bg-raised p-1.5 shadow-float outline-none",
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

export function Tabs<T extends string>({ value, onChange, tabs, children, label }: { value: T; onChange: (v: T) => void; tabs: { value: T; label: string; count?: number }[]; children: ReactNode; label: string }) {
  return (
    <RTabs.Root value={value} onValueChange={(v) => onChange(v as T)}>
      <RTabs.List aria-label={label} className="no-scrollbar -mx-1 flex gap-1 overflow-x-auto overflow-y-hidden border-b border-line px-1">
        {tabs.map((tab) => (
          <RTabs.Trigger
            key={tab.value}
            value={tab.value}
            className="relative h-11 shrink-0 px-3 text-sm font-medium text-ink-3 transition-colors hover:text-ink data-[state=active]:text-ink data-[state=active]:after:absolute data-[state=active]:after:inset-x-3 data-[state=active]:after:bottom-0 data-[state=active]:after:h-0.5 data-[state=active]:after:rounded-full data-[state=active]:after:bg-ink"
          >
            {tab.label}
            {typeof tab.count === "number" && <span className="ml-1.5 text-xs text-ink-3">{tab.count}</span>}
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

export function Page({ title, description, actions, children, width = "max-w-3xl" }: { title: string; description?: ReactNode; actions?: ReactNode; children: ReactNode; width?: string }) {
  return (
    <div className="relative h-full overflow-y-auto">
      <div className={cn("mx-auto w-full px-5 pt-6 pb-20 sm:px-8 sm:pt-12", width)}>
        <header className="mb-7 flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <h1 className="font-display text-[1.75rem] leading-tight text-ink sm:text-[2rem]">{title}</h1>
            {description && <p className="mt-2 max-w-xl text-[0.9375rem] text-ink-2">{description}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </header>
        {children}
      </div>
    </div>
  );
}

export function SectionTitle({ children, hint, action }: { children: ReactNode; hint?: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-3 flex items-end justify-between gap-3">
      <div>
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
        <p className="ui-label text-ink">{title}</p>
        {description && <p className="mt-0.5 ui-hint text-ink-3">{description}</p>}
      </div>
      {children && <div className={cn("min-w-0 max-w-full shrink-0", stack && "w-full")}>{children}</div>}
    </div>
  );
}

export function EmptyState({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center rounded-2xl border border-dashed border-line-strong px-6 py-12 text-center">
      {icon && <div className="mb-4 grid size-11 place-items-center rounded-2xl bg-sunken text-ink-2">{icon}</div>}
      <p className="font-medium text-ink">{title}</p>
      {children && <p className="mt-1 max-w-sm text-sm text-ink-3">{children}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded-md border border-line bg-sunken px-1.5 py-0.5 font-sans text-[0.6875rem] font-medium text-ink-3">{children}</kbd>;
}

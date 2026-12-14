// Building blocks for the Inbox screens.
import {
  ACCESS,
  CONTEXTS,
  CLAUDE_EFFORTS,
  EFFORTS,
  MODELS,
  VISIBILITY,
  fileName,
  type Access,
  type Channel,
  type Command,
  type McpServer,
  type Model,
  type NewMessage,
  type NewThread as ThreadRequest,
  type Person,
  type Places,
  type Status,
  type Thread,
  type Unread,
  type Visibility,
} from '@acocrew/shared';
import { Link, useRouter, type RouterHistory } from '@tanstack/react-router';
import {
  memo,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import {
  ArrowUp,
  Brain,
  Check,
  ChevronDown,
  ChartColumn,
  ChevronRight,
  Clock,
  FileText,
  FolderGit2,
  GitBranch,
  Globe,
  Layers,
  LoaderCircle,
  Lock,
  LogOut,
  Menu,
  MessagesSquare,
  MoreHorizontal,
  Paperclip,
  Pin,
  Plug,
  Plus,
  Search,
  Settings as Cog,
  ShieldCheck,
  Sparkles,
  Square,
  SquarePen,
  Trash2,
  X,
  Zap,
  ZoomIn,
  ZoomOut,
  Maximize,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch';
import { CommandMenu, suggest, useCommands, useSuggestions } from './commands';
import {
  attachedTo,
  draftOf,
  draftsIn,
  dropDraft,
  editDraft,
  hasContent,
  useDraft,
  useDrafts,
  type Draft,
} from './drafts';
import { imageUrl, uploadFile, uploadImage } from './images';
import {
  clearSetup,
  createThread,
  type Setup,
  deleteThread,
  githubChoices,
  loadGithub,
  logOut,
  needsYou,
  pinThread,
  prefetchThread,
  reconnectMcp,
  renameThread,
  request,
  retitleThread,
  setNavOpen,
  switchGithub,
  useApp,
  useMe,
} from './store';

// Each person keeps one of these colors everywhere, worked out from their id.
const COLORS = [
  'bg-indigo-500',
  'bg-sky-500',
  'bg-emerald-500',
  'bg-amber-500',
  'bg-rose-500',
  'bg-violet-500',
  'bg-teal-500',
  'bg-fuchsia-500',
];
const colorOf = (id: string) => COLORS[[...id].reduce((sum, letter) => sum + letter.charCodeAt(0), 0) % COLORS.length];

export const agentName = (agent: Thread['agent']) => (agent === 'codex' ? 'Codex' : 'Claude');

// The agent's picture, or a person's: the first letter of their name on their color.
export function Avatar({ agent, person, small }: { agent?: Thread['agent']; person?: Person; small?: boolean }) {
  const color =
    agent === 'codex' ? 'bg-indigo-500' : agent ? 'bg-[#d97757]' : person ? colorOf(person.id) : 'bg-muted-foreground';
  return (
    <div
      title={agent ? agentName(agent) : person?.name}
      className={`grid shrink-0 place-items-center font-semibold text-white uppercase ${color} ${
        small ? 'size-6 rounded-md text-xs' : 'size-9 rounded-lg'
      }`}
    >
      {agent ? <Sparkles size={18} /> : (person?.name[0] ?? '?')}
    </div>
  );
}

// How many faces a stack shows before the rest becomes a number.
const STACK = 4;

// The people who wrote in a thread, as overlapping pictures.
export function AvatarStack({ ids }: { ids: string[] }) {
  const people = useApp((state) => state.people);
  const faces = ids.flatMap((id) => people.find((person) => person.id === id) ?? []);
  return (
    <span className="flex shrink-0 items-center -space-x-1.5">
      {faces.slice(0, STACK).map((person) => (
        <span key={person.id} className="rounded-lg ring-2 ring-background">
          <Avatar person={person} small />
        </span>
      ))}
      {faces.length > STACK && <span className="pl-3 text-xs text-muted-foreground">+{faces.length - STACK}</span>}
    </span>
  );
}

// Who is logged in, at the bottom of the sidebar. Opens a small menu with Settings, Statistics (for admins) and
// Log out.
export function UserMenu() {
  const me = useMe();
  const [open, setOpen] = useState(false);
  const row = 'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted';
  return (
    <div className="relative mt-auto border-t border-white/10 p-2">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-label="Your account"
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-sidebar-accent"
      >
        <Avatar person={me} small />
        <span className="min-w-0 flex-1 truncate font-medium">{me.name}</span>
        <ChevronDown size={14} className="shrink-0 rotate-180 opacity-60" />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute inset-x-2 bottom-full z-50 mb-1 rounded-lg border border-border bg-card p-1 text-foreground shadow-xl">
            <div className="truncate px-2 py-1 text-xs text-muted-foreground">@{me.username}</div>
            <Link to="/settings" onClick={() => setNavOpen(false)} className={row}>
              <Cog size={15} className="text-muted-foreground" />
              Settings
            </Link>
            {me.admin && (
              <Link to="/statistics" onClick={() => setNavOpen(false)} className={row}>
                <ChartColumn size={15} className="text-muted-foreground" />
                Statistics
              </Link>
            )}
            <button type="button" onClick={() => void logOut()} className={row}>
              <LogOut size={15} className="text-muted-foreground" />
              Log out
            </button>
          </div>
        </>
      )}
    </div>
  );
}

const STATUS: Record<Status, { label: string; color: string; tint: string; dot: string }> = {
  working: { label: 'Working', color: 'text-amber-600', tint: 'bg-amber-500/10', dot: 'bg-amber-500 animate-pulse' },
  waiting: { label: 'Waiting', color: 'text-sky-600', tint: 'bg-sky-500/10', dot: 'bg-sky-500' },
  needs: { label: 'Needs an answer', color: 'text-rose-600', tint: 'bg-rose-500/10', dot: 'bg-rose-500' },
  failed: { label: 'Failed', color: 'text-rose-600', tint: 'bg-rose-500/10', dot: 'bg-rose-500' },
  done: { label: 'Done', color: 'text-emerald-600', tint: 'bg-emerald-500/10', dot: 'bg-emerald-500' },
};
export const statusLabel = (s: Status) => STATUS[s].label;
export const statusColor = (s: Status) => STATUS[s].color;

// How long something took, or has been taking. `label` is a word to go before it. Without one, short things
// show nothing.
type ElapsedProps = { from: number; to?: number; label?: string; className?: string };
export function Elapsed({ from, to, label = '', className = '' }: ElapsedProps) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (to) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [to]);
  // Never below zero, also when this device's clock is behind the server's.
  const seconds = Math.max(0, Math.floor(((to ?? now) - from) / 1000));
  if (!label && seconds < (to ? 1 : 3)) return null;
  const two = (n: number) => String(n % 60).padStart(2, '0');
  const minutes = Math.floor(seconds / 60);
  let text = `${seconds}s`;
  if (minutes >= 1) text = `${minutes}m ${two(seconds)}s`;
  if (minutes >= 60) text = `${Math.floor(minutes / 60)}h ${two(minutes)}m`;
  return (
    <span className={`shrink-0 tabular-nums ${className}`}>
      {label && `${label} `}
      {text}
    </span>
  );
}

export function StatusDot({ status }: { status: Status }) {
  return <span className={`inline-block size-2 shrink-0 rounded-full ${STATUS[status].dot}`} />;
}

export function StatusBadge({ status }: { status: Status }) {
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ${STATUS[status].color} ${STATUS[status].tint}`}
    >
      <StatusDot status={status} />
      {STATUS[status].label}
    </span>
  );
}

export function NavButton() {
  return (
    <button
      onClick={() => setNavOpen(true)}
      className="-ml-1 rounded-md p-1.5 text-muted-foreground hover:bg-muted md:hidden"
      aria-label="Open menu"
    >
      <Menu size={20} />
    </button>
  );
}

// Sidebar that is always visible on desktop and slides in on phones.
export function Drawer({ children, className = '' }: { children: ReactNode; className?: string }) {
  const navOpen = useApp((state) => state.navOpen);
  return (
    <>
      {navOpen && <div className="absolute inset-0 z-30 bg-black/50 md:hidden" onClick={() => setNavOpen(false)} />}
      <nav
        className={`absolute inset-y-0 left-0 z-40 flex w-72 shrink-0 flex-col bg-sidebar text-sidebar-foreground transition-transform md:static md:translate-x-0 ${
          navOpen ? 'translate-x-0' : '-translate-x-full'
        } ${className}`}
      >
        {children}
      </nav>
    </>
  );
}

// An image, shown small. A click opens it big over the page, where it zooms (wheel, pinch, double click or the
// buttons) and drags. Escape closes it (the browser does this for a dialog), and so do the close button and a click
// beside the image that did not end a drag. The popup sits in <body>, since the image can sit inside a paragraph.
export function Picture({ src, alt = '', className }: { src: string; alt?: string; className: string }) {
  const popup = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const dragged = useRef(false);
  useEffect(() => {
    if (open) popup.current?.showModal();
  }, [open]);
  const beside = (e: MouseEvent) => {
    if (!dragged.current && !(e.target as Element).closest('img, button')) popup.current?.close();
  };
  const round = 'grid size-9 place-items-center rounded-full bg-black/60 text-white hover:bg-black';
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} aria-label="View image" className="block max-w-full">
        <img src={src} alt={alt} className={`cursor-zoom-in rounded-md border border-border ${className}`} />
      </button>
      {open &&
        createPortal(
          <dialog
            ref={popup}
            onClose={() => setOpen(false)}
            onClick={beside}
            className="size-full max-h-none max-w-none bg-black/80 p-0 open:block"
          >
            <TransformWrapper
              maxScale={20}
              // The default grows 1.5x per mouse wheel notch. This is 0.4x, and still smooth on a trackpad.
              wheel={{ step: 0.004 }}
              doubleClick={{ mode: 'toggle' }}
              onPanningStart={() => (dragged.current = false)}
              onPanning={() => (dragged.current = true)}
              onPinch={() => (dragged.current = true)}
            >
              {({ zoomIn, zoomOut, resetTransform }) => (
                <>
                  <TransformComponent
                    wrapperStyle={{ width: '100%', height: '100%' }}
                    contentStyle={{ width: '100%', height: '100%', alignItems: 'center', justifyContent: 'center' }}
                  >
                    <img src={src} alt={alt || 'Image'} className="max-h-full max-w-full object-contain p-4" />
                  </TransformComponent>
                  <div className="absolute top-3 right-3 flex gap-2">
                    <button type="button" aria-label="Zoom in" onClick={() => zoomIn()} className={round}>
                      <ZoomIn size={18} />
                    </button>
                    <button type="button" aria-label="Zoom out" onClick={() => zoomOut()} className={round}>
                      <ZoomOut size={18} />
                    </button>
                    <button type="button" aria-label="Fit" onClick={() => resetTransform()} className={round}>
                      <Maximize size={18} />
                    </button>
                    <button type="button" aria-label="Close" onClick={() => popup.current?.close()} className={round}>
                      <X size={18} />
                    </button>
                  </div>
                </>
              )}
            </TransformWrapper>
          </dialog>,
          document.body,
        )}
    </>
  );
}

// An attached file that is not an image, shown by its name.
export function FileChip({ id }: { id: string }) {
  return (
    <span
      title={fileName(id)}
      className="flex h-full min-h-10 max-w-56 items-center gap-2 rounded-md border border-border bg-card px-3 text-sm"
    >
      <FileText size={16} className="shrink-0 text-muted-foreground" />
      <span className="truncate">{fileName(id)}</span>
    </span>
  );
}

// An image goes as an image, so Claude sees it. Any other file, and an image the browser cannot read (HEIC,
// SVG), is put in the folder Claude works in. Gives back which list its id goes in, and the id.
async function upload(file: File): Promise<['images' | 'files', string]> {
  const image = file.type.startsWith('image/') && (await uploadImage(file).catch(() => ''));
  return image ? ['images', image] : ['files', await uploadFile(file)];
}

// Something attached in the message box, with a button in its corner to take it out again.
function Removable({ onRemove, children }: { onRemove: () => void; children: ReactNode }) {
  return (
    <div className="relative">
      {children}
      <button
        type="button"
        onClick={onRemove}
        aria-label="Remove"
        className="absolute -top-1.5 -right-1.5 grid size-5 place-items-center rounded-full border border-border bg-card text-muted-foreground hover:text-foreground"
      >
        <X size={12} />
      </button>
    </div>
  );
}

type Option = { id: string; name: string; hint: string };

type PickerProps = {
  icon: ReactNode;
  value: string;
  options: Option[];
  onChange: (v: string) => void;
  menuClass?: string;
  // The menu opens under the button. Without this it opens above, as in the message box.
  down?: boolean;
  // There is no room for every label, so some pickers show only their icon: on phones, or everywhere.
  labelClass?: string;
  // The label is short and has room, so it is not cut off on phones.
  fullLabel?: boolean;
  // For long lists: the menu gets a box to type in, which narrows the list. These words show in it while empty.
  search?: string;
};

const ICON_ON_PHONE = 'hidden sm:flex';

export function Picker({
  icon,
  value,
  options,
  onChange,
  menuClass = 'left-0',
  down,
  labelClass,
  fullLabel,
  search,
}: PickerProps) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  // A value that is not among the options (a proxy model while the proxy is away) still shows as itself.
  const picked = options.find((o) => o.id === value)?.name ?? value;
  const words = typed.trim().toLowerCase();
  const shown = options.filter((o) => `${o.name} ${o.hint}`.toLowerCase().includes(words));
  const pick = (id: string) => {
    onChange(id);
    setOpen(false);
    setTyped('');
  };
  // A label that shows on phones and may be cut off is the one thing in a tight row that gives up width.
  const squeezes = !labelClass && !fullLabel;
  return (
    <div className={`relative ${squeezes ? 'min-w-0' : 'shrink-0'}`}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        title={picked}
        aria-label={picked}
        className="flex max-w-full items-center gap-1.5 rounded-md [&_svg]:shrink-0 px-2 py-1.5 text-sm whitespace-nowrap text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        {icon}
        <span className={`min-w-0 items-center gap-1.5 ${labelClass ?? 'flex'}`}>
          <span className={fullLabel ? '' : 'max-w-20 truncate sm:max-w-none'}>{picked}</span>
          <ChevronDown size={14} />
        </span>
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div
            className={`absolute z-50 rounded-lg border border-border bg-card p-1 text-foreground shadow-xl ${down ? 'top-full mt-1' : 'bottom-full mb-1'} ${search ? 'w-72' : 'w-52'} ${menuClass}`}
          >
            <div className="max-h-80 overflow-y-auto">
              {shown.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  onClick={() => pick(o.id)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{o.name}</span>
                    <span className="block truncate text-xs text-muted-foreground">{o.hint}</span>
                  </span>
                  {o.id === value && <Check size={14} className="shrink-0 text-primary" />}
                </button>
              ))}
              {shown.length === 0 && <p className="px-2 py-1.5 text-sm text-muted-foreground">Nothing matches.</p>}
            </div>
            {/* Below the list, so it stays where it is while the list above it gets shorter. */}
            {search && (
              <label className="mt-1 flex items-center gap-2 border-t border-border px-2 pt-2 pb-1 text-muted-foreground">
                <Search size={14} className="shrink-0" />
                <input
                  autoFocus
                  value={typed}
                  placeholder={search}
                  onChange={(e) => setTyped(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && shown.length > 0 && pick(shown[0].id)}
                  className="w-full bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground md:text-sm"
                />
              </label>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// A lock for what only some people see, a globe for what everyone does.
export function VisibilityIcon({ visibility, size = 14 }: { visibility: Visibility; size?: number }) {
  return visibility === 'private' ? <Lock size={size} /> : <Globe size={size} />;
}

// The small lock that a private thread or automation has in a list.
export function PrivateMark({ visibility }: { visibility: Visibility }) {
  if (visibility === 'public') return null;
  return (
    <span title="Private" className="shrink-0 text-muted-foreground">
      <Lock size={12} />
    </span>
  );
}

// Who sees a new thread or an automation. Shows only its icon on phones.
type VisibilityPickerProps = { value: Visibility; onChange: (visibility: Visibility) => void; down?: boolean };
export function VisibilityPicker({ value, onChange, down }: VisibilityPickerProps) {
  return (
    <Picker
      icon={<VisibilityIcon visibility={value} />}
      value={value}
      options={VISIBILITY}
      onChange={(visibility) => onChange(visibility as Visibility)}
      menuClass="-left-40 sm:left-0"
      labelClass={ICON_ON_PHONE}
      down={down}
    />
  );
}

// GitHub's mark. The icon set has no logos.
const GithubMark = () => (
  <svg viewBox="0 0 24 24" width={14} height={14} fill="currentColor" aria-hidden>
    <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
  </svg>
);

// Which GitHub account the machine works as, for an admin to switch right where a thread is started. It is not
// a setting of the thread: a switch is for everyone and every thread, as in Settings. Not there when there is
// nothing to pick: one account, none, or a machine without the GitHub CLI. Shows only its icon on phones.
function GithubPicker() {
  const { admin } = useMe();
  const accounts = useApp((state) => state.github);
  useEffect(() => {
    if (admin) loadGithub().catch(() => {});
  }, [admin]);
  if (!admin) return null;
  return githubChoices(accounts).map((list) => (
    <Picker
      key={list[0].host}
      icon={<GithubMark />}
      value={list.find((account) => account.active)?.login ?? ''}
      options={list.map(({ host, login }) => ({ id: login, name: login, hint: `${host}, for everyone` }))}
      // A switch that fails puts the account that is still the active one back on the button.
      onChange={(login) => void switchGithub(list.find((account) => account.login === login)!).catch(() => {})}
      menuClass="right-0 sm:right-auto sm:left-0"
      labelClass={ICON_ON_PHONE}
    />
  ));
}

// What the user picked for the next message: which model, how hard it thinks, how much it keeps in view,
// whether it runs in fast mode, and whether it asks first.
export type Settings = Omit<NewMessage, 'text' | 'images' | 'files'>;

export const NEW_THREAD: Settings = {
  model: MODELS[0].id,
  effort: 'medium',
  context: '1m',
  fast: false,
  access: 'full',
};

// The level of `efforts` closest to `effort`, the higher one on a tie. The model proxy does the same with a level a
// model does not have, so the picker shows what will really be asked for.
export function nearestEffort(efforts: string[], effort: string) {
  const at = (id: string) => EFFORTS.findIndex((option) => option.id === id);
  const away = (id: string) => Math.abs(at(id) - at(effort));
  return efforts.toSorted((a, b) => away(a) - away(b) || at(b) - at(a))[0] ?? effort;
}

const AGENTS = [
  { id: 'claude', name: agentName('claude'), hint: 'Claude Code' },
  { id: 'codex', name: agentName('codex'), hint: 'Codex App Server' },
] satisfies (Option & { id: Thread['agent'] })[];
const CODEX_ACCESS = ACCESS.map((option) =>
  option.id === 'full' ? { ...option, hint: 'Codex acts without asking' } : option,
);

// The settings as they run on `model`: a level picked before the model changed (by a teammate, or in the list) runs as
// the closest one it has, and a speed it does not offer as standard speed. The pickers show these, and they are sent.
// A model the list does not know (yet) keeps both as they are.
export const fitSettings = (settings: Settings, model?: Model): Settings =>
  model
    ? {
        ...settings,
        effort: nearestEffort(model.efforts, settings.effort),
        serviceTier: model.speeds?.some((speed) => speed.id === settings.serviceTier) ? settings.serviceTier : null,
      }
    : settings;

// What a new thread starts with. A Codex one starts on Codex's default model (listed first) and its effort.
export function newThreadSettings(draft: Draft, codexModels: Model[]): Settings {
  if (draft.agent !== 'codex') return { ...NEW_THREAD, ...draft.settings };
  const picked = draft.codexSettings ?? {};
  const model = codexModels.find((option) => option.id === picked.model) ?? codexModels[0];
  return {
    model: model?.id ?? '',
    effort: picked.effort ?? model?.defaultEffort ?? 'medium',
    serviceTier: picked.serviceTier ?? null,
    access: picked.access ?? NEW_THREAD.access,
    context: '200k',
    fast: false,
  };
}

const SPEEDS = [
  { id: 'off', name: 'Standard', hint: 'Normal speed and price' },
  { id: 'on', name: 'Fast', hint: 'Quicker answers, costs more' },
];

// What a message box holds: the words, and the ids of the images and other files added to them.
export type Box = { text: string; images: string[]; files: string[] };

type ComposerProps = {
  placeholder: string;
  // The box does not keep what it holds. Whoever shows it does, so it can outlive the screen.
  value: Box;
  onChange: (change: (value: Box) => Box) => void;
  settings: Settings;
  // Without this, settings are fixed for the life of the thread.
  onSettings?: (settings: Settings) => void;
  agent?: Thread['agent'];
  blocked?: boolean;
  clearOnSend?: boolean;
  // Gets the settings as they will run: fitted to the model, as the pickers show them.
  onSend: (message: Box, settings: Settings) => Promise<unknown>;
  // What Claude can run, suggested while a `/name` is being typed.
  commands: Command[];
  // Send works with an empty box too (a picked answer to a question needs no typing).
  canSendEmpty?: boolean;
  // The box takes words only (an answer to Claude's question cannot carry files or run a command).
  textOnly?: boolean;
  // The box takes words and commands but nothing attached.
  noAttachments?: boolean;
  // Given while Claude is doing something that can be stopped.
  onStop?: () => void;
  autoFocus?: boolean;
  onFocus?: () => void;
  // The send button says this word instead of showing an arrow.
  sendLabel?: string;
};

// The place to type in a message box. It starts 2 lines tall and grows with the text up to 8 lines, then
// scrolls inside. The extra spacing(3) matches pt-3.
export const BOX =
  'block field-sizing-content max-h-[calc(8lh+--spacing(3))] min-h-[calc(2lh+--spacing(3))] w-full resize-none bg-transparent px-3.5 pt-3 text-base text-foreground outline-none placeholder:text-muted-foreground md:text-sm';

// Enter starts a new line in a message box, so a phone keyboard never sends by itself. Cmd+Enter on a Mac,
// or Ctrl+Enter elsewhere, sends. On a phone the send button does.
export const sends = (e: { key: string; metaKey: boolean; ctrlKey: boolean }) =>
  e.key === 'Enter' && (e.metaKey || e.ctrlKey);
export const SEND_KEYS = '⌘+Enter or Ctrl+Enter';

export function Composer({
  placeholder,
  value,
  onChange,
  settings,
  onSettings,
  agent = 'claude',
  blocked,
  clearOnSend = true,
  onSend,
  commands,
  canSendEmpty,
  textOnly,
  noAttachments,
  onStop,
  autoFocus,
  onFocus,
  sendLabel,
}: ComposerProps) {
  const { text } = value;
  const codex = agent === 'codex';
  const attachmentFree = noAttachments || textOnly;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  // Files are uploaded as soon as they are added. These are the ids the server gave back.
  // While the box takes words only, files added before are set aside until it takes them again.
  const images = attachmentFree ? [] : value.images;
  const files = attachmentFree ? [] : value.files;
  const [uploading, setUploading] = useState(0);
  // A file is being dragged over the page.
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  // Nothing is suggested while the box takes words only. Codex is told to use a skill with `$name`.
  const write = (command: Command) => `${codex && command.skill ? '$' : '/'}${command.name}`;
  const list = useSuggestions(box, (caret) => (textOnly ? null : suggest(commands, text, caret, codex)), write);
  const clean = text.trim();
  const ready = Boolean(clean || images.length || files.length || canSendEmpty) && !sending && !uploading && !blocked;
  // Pasting, dropping and the attach button all end up here. Whether this did anything with the files.
  const attach = (list: Iterable<File>) => {
    const picked = attachmentFree ? [] : [...list];
    if (!picked.length) return false;
    setError('');
    setUploading((count) => count + picked.length);
    for (const file of picked) {
      upload(file)
        .then(([kind, id]) => onChange((value) => ({ ...value, [kind]: [...value[kind], id] })))
        .catch((err: Error) => setError(err.message))
        .finally(() => setUploading((count) => count - 1));
    }
    return true;
  };
  // A file can be dropped anywhere on the page. Dropped elsewhere, the browser would leave the app to show it,
  // so a drop is stopped even while the box takes nothing.
  const over = useEffectEvent((e: DragEvent) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    setDragging(true);
  });
  const dropped = useEffectEvent((e: DragEvent) => {
    setDragging(false);
    if (!e.dataTransfer?.types.includes('Files') || e.defaultPrevented) return;
    e.preventDefault();
    attach(e.dataTransfer.files);
  });
  useEffect(() => {
    // A drag that leaves the window has no element it goes to.
    const left = (e: DragEvent) => !e.relatedTarget && setDragging(false);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', left);
    window.addEventListener('drop', dropped);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', left);
      window.removeEventListener('drop', dropped);
    };
  }, []);
  const models = useApp((state) => (codex ? state.codexModels : state.models));
  const model = models.find((option) => option.id === settings.model);
  // A model the list does not have (a proxy model while the proxy is away) keeps every level Claude has on offer.
  const efforts = EFFORTS.filter((option) => (model?.efforts ?? CLAUDE_EFFORTS).includes(option.id));
  const fitted = fitSettings(settings, model);
  // The text stays in the box until the server has taken it, so a failed send loses nothing.
  const submit = async () => {
    if (!ready) return;
    setSending(true);
    setError('');
    try {
      await onSend({ text: clean, images, files }, fitted);
      if (clearOnSend)
        onChange((value) => ({
          text: '',
          images: value.images.filter((id) => !images.includes(id)),
          files: value.files.filter((id) => !files.includes(id)),
        }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not send.');
    }
    setSending(false);
  };
  return (
    <div className="relative rounded-xl border border-border bg-card shadow-sm focus-within:border-primary">
      {dragging && !attachmentFree && (
        <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-xl border-2 border-dashed border-primary bg-card/90 text-sm font-medium text-primary">
          Drop files to attach
        </div>
      )}
      <CommandMenu list={list} write={write} />
      {(images.length > 0 || files.length > 0 || uploading > 0) && (
        <div className="flex flex-wrap gap-2 px-3.5 pt-3">
          {images.map((id) => (
            <Removable
              key={id}
              onRemove={() => onChange((value) => ({ ...value, images: value.images.filter((other) => other !== id) }))}
            >
              <Picture src={imageUrl(id)} className="size-16 object-cover" />
            </Removable>
          ))}
          {files.map((id) => (
            <Removable
              key={id}
              onRemove={() => onChange((value) => ({ ...value, files: value.files.filter((other) => other !== id) }))}
            >
              <FileChip id={id} />
            </Removable>
          ))}
          {uploading > 0 && (
            <div className="grid size-16 place-items-center rounded-md border border-border text-muted-foreground">
              <LoaderCircle size={16} className="animate-spin" />
            </div>
          )}
        </div>
      )}
      <textarea
        ref={box}
        autoFocus={autoFocus}
        onFocus={onFocus}
        value={text}
        placeholder={placeholder}
        onChange={(e) => {
          const text = e.target.value;
          onChange((value) => ({ ...value, text }));
          list.edited();
        }}
        onSelect={list.moved}
        onBlur={list.close}
        onPaste={(e) => {
          // Spreadsheets and documents put a picture of the copied cells next to the formatted words. The
          // words win. A copied image file comes with its name as plain words only, and is still an image.
          if (e.clipboardData.getData('text/html') && e.clipboardData.getData('text/plain')) return;
          if (attach(e.clipboardData.files)) e.preventDefault();
        }}
        onKeyDown={(e) => {
          // A key pressed while a word is being put together (Chinese, Japanese, Korean) belongs to that.
          if (e.nativeEvent.isComposing || list.key(e) || !sends(e)) return;
          e.preventDefault();
          void submit();
        }}
        className={BOX}
      />
      {error && <p className="px-3.5 pb-1 text-xs text-rose-500">{error}</p>}
      <div className="flex items-center gap-0.5 px-1.5 pb-1.5">
        {!attachmentFree && (
          <>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                attach(e.target.files ?? []);
                // Cleared so that picking the same file again counts as a change.
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => picker.current?.click()}
              aria-label="Attach files"
              title="Attach files"
              className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Paperclip size={15} />
            </button>
          </>
        )}
        {onSettings && (
          <Picker
            icon={<Sparkles size={14} className="text-primary" />}
            value={settings.model}
            options={models}
            search="Search models"
            onChange={(id) => {
              const picked = models.find((option) => option.id === id)!;
              // A model that says which effort it starts with starts there.
              const effort = picked.defaultEffort ?? nearestEffort(picked.efforts, settings.effort);
              onSettings({ ...settings, model: id, effort });
            }}
          />
        )}
        {/* Only the levels the model has. Not there for a model whose thinking cannot be set.
            Nudged left on phones so the menus stay on screen. */}
        {onSettings && (!codex || model) && efforts.length > 0 && (
          <Picker
            icon={<Brain size={14} />}
            // A level saved before the model's levels were known shows as the one that will run.
            value={fitted.effort}
            options={efforts}
            onChange={(effort) => onSettings({ ...settings, effort })}
            menuClass="-left-20 sm:left-0"
            labelClass={ICON_ON_PHONE}
          />
        )}
        {onSettings && model?.bigContext && (
          <Picker
            icon={<Layers size={14} />}
            value={settings.context}
            options={CONTEXTS}
            onChange={(context) => onSettings({ ...settings, context })}
            menuClass="-left-28 sm:left-0"
            labelClass={ICON_ON_PHONE}
          />
        )}
        {onSettings && model?.fast && (
          <Picker
            icon={<Zap size={14} className={settings.fast ? 'text-primary' : ''} />}
            value={settings.fast ? 'on' : 'off'}
            options={SPEEDS}
            onChange={(speed) => onSettings({ ...settings, fast: speed === 'on' })}
            menuClass="-left-36 sm:left-0"
            labelClass="hidden"
          />
        )}
        {/* Codex's faster service tiers, next to standard speed. */}
        {onSettings && Boolean(model?.speeds?.length) && (
          <Picker
            icon={<Zap size={14} className={fitted.serviceTier ? 'text-primary' : ''} />}
            value={fitted.serviceTier ?? SPEEDS[0].id}
            options={[SPEEDS[0], ...model!.speeds!]}
            onChange={(speed) => onSettings({ ...settings, serviceTier: speed === SPEEDS[0].id ? null : speed })}
            menuClass="-left-36 sm:left-0"
            labelClass="hidden"
          />
        )}
        {onSettings && (
          <Picker
            icon={<ShieldCheck size={14} />}
            value={settings.access}
            options={codex ? CODEX_ACCESS : ACCESS}
            onChange={(access) => onSettings({ ...settings, access: access as Access })}
            menuClass="-left-40 sm:left-0"
            labelClass={ICON_ON_PHONE}
          />
        )}
        <div className="flex-1" />
        {onStop && (
          <button
            type="button"
            onClick={onStop}
            aria-label="Stop"
            title={`Stop ${agentName(agent)}`}
            className="mr-1 grid size-8 shrink-0 place-items-center rounded-full bg-rose-500/10 text-rose-500 hover:bg-rose-500/20"
          >
            <Square size={13} fill="currentColor" />
          </button>
        )}
        <button
          type="button"
          onClick={() => void submit()}
          disabled={!ready}
          aria-label={sendLabel ?? 'Send'}
          title={`${sendLabel ?? 'Send'} (${SEND_KEYS})`}
          className={`shrink-0 rounded-full bg-primary text-primary-foreground disabled:opacity-40 ${sendLabel ? 'px-3.5 py-1.5 text-sm font-semibold' : 'grid size-8 place-items-center'}`}
        >
          {sendLabel ?? <ArrowUp size={16} />}
        </button>
      </div>
    </div>
  );
}

// `iconOnly` is for where room is tight: a small square with just the plus, as tall as the button with words.
export function NewThreadButton({ channelId, iconOnly }: { channelId: string; iconOnly?: boolean }) {
  // Without the words, hovering and screen readers still say what it does.
  const label = iconOnly ? 'New thread' : undefined;
  return (
    <Link
      to="/c/$channelId/new/{-$draftId}"
      // No draft is named, so a fresh one is begun, also when a draft is on screen.
      params={{ channelId, draftId: undefined }}
      aria-label={label}
      title={label}
      className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg bg-primary text-sm font-semibold text-primary-foreground hover:opacity-90 ${iconOnly ? 'size-9' : 'px-3.5 py-2'}`}
    >
      <Plus size={16} />
      {!iconOnly && 'New Thread'}
    </Link>
  );
}

// Where a new thread works.
const PLACES = [
  { id: 'new', name: 'New worktree', hint: 'A fresh copy, on a new branch' },
  { id: 'existing', name: 'Existing worktree', hint: 'Carry on where a thread left off' },
];

// What git has in a repository: the branches and worktrees a thread can start from. Empty until the server answers.
export function usePlaces(channelId: string) {
  const [places, setPlaces] = useState<Places>({ branches: [], worktrees: [] });
  useEffect(() => {
    request<Places>(`/api/channels/${channelId}/places`).then(setPlaces, () => {});
  }, [channelId]);
  return places;
}

// A branch as a row of a picker.
export const branchOption = ({ name, remote }: Places['branches'][number]) => ({
  id: name,
  name,
  hint: remote ? `On ${remote}. The newest commit is fetched first` : 'On this machine',
});

// Only return a destination if the sender stayed here. Leaving and coming back also cancels the redirect.
export async function startFromDraft(history: RouterHistory, draftId: string, body: ThreadRequest) {
  let follow = true;
  const leave = () => {
    follow = false;
  };
  const unsubscribe = history.subscribe(leave);
  document.addEventListener('visibilitychange', leave);
  try {
    const thread = await createThread(draftId, body);
    if (!thread) return;
    const draft = draftOf(draftId);
    // Another browser tab may have changed the draft while Git was busy.
    if (
      draft.text.trim() === body.text &&
      JSON.stringify(draft.images) === JSON.stringify(body.images) &&
      JSON.stringify(draft.files) === JSON.stringify(body.files)
    )
      dropDraft(draftId);
    if (follow && !document.hidden) return thread;
  } finally {
    unsubscribe();
    document.removeEventListener('visibilitychange', leave);
  }
}

function SetupProgress({ setup }: { setup: Extract<Setup, { startedAt: number }> }) {
  const label =
    setup.stage === 'fetch'
      ? 'Fetching latest changes'
      : setup.stage === 'worktree'
        ? 'Creating worktree'
        : 'Starting thread';
  return (
    <span className="inline-flex items-center gap-1.5">
      <LoaderCircle size={13} className="animate-spin" />
      <span role="status">{label}</span>
      <Elapsed from={setup.startedAt} label="·" />
    </span>
  );
}

// The only way to post in a channel: start a thread. `title` goes where "Start a thread" would be.
// Everything typed and picked is kept as the draft `draftId`, so it is still there when the person comes back.
type NewThreadProps = { channel: Channel; draftId: string; title?: ReactNode };
export function NewThread({ channel, draftId, title }: NewThreadProps) {
  const threads = useApp((state) => state.threads);
  const router = useRouter();
  const setup = useApp((state) => state.setups[draftId]);
  const channelId = channel.id;
  const draft = useDraft(draftId);
  const edit = (patch: Partial<Draft>) => editDraft(draftId, { channelId, ...patch });
  const agent = draft.agent ?? 'claude';
  const codex = agent === 'codex';
  const codexModels = useApp((state) => state.codexModels);
  const codexReady = codexModels.length > 0;
  const settings = newThreadSettings(draft, codexModels);
  const place = draft.place ?? PLACES[0].id;
  const visibility = draft.visibility ?? 'private';
  const commands = useCommands(`channel=${channelId}&agent=${agent}`);
  const places = usePlaces(channelId);
  const branches = places.branches.map(branchOption);
  // A worktree is easier to tell by what its last thread was about than by its branch. The worktrees used
  // last come first.
  const worktrees = places.worktrees
    .map(({ path, branch }) => {
      const last = threads
        .filter((thread) => thread.channelId === channelId && (thread.path ?? channel.path) === path)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
      const hint = path === channel.path ? 'The repository folder' : (last?.title ?? path);
      return { id: path, name: branch ?? path, hint, usedAt: last?.updatedAt ?? 0 };
    })
    .sort((a, b) => b.usedAt - a.usedAt);
  // Until something is picked, a new worktree starts from the first branch, and an existing one is the first.
  // The same goes for a pick that git no longer has (a draft can be older than a branch or a worktree).
  const pickOf = (list: Option[], id?: string) => (list.find((option) => option.id === id) ?? list[0])?.id;
  const from = pickOf(branches, draft.from);
  const path = pickOf(worktrees, draft.path);
  const fresh = place === 'new';
  const list = fresh ? branches : worktrees;
  if (setup && 'startedAt' in setup)
    return (
      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
        <p className="truncate font-medium">
          {draft.text || 'New thread'} in #{channel.name}
        </p>
        <SetupProgress setup={setup} />
        <p className="text-sm text-muted-foreground">
          You can switch threads. {agentName(agent)} will start automatically when setup finishes.
        </p>
        <Link className="text-sm text-primary hover:underline" to="/c/$channelId" params={{ channelId }}>
          Back to threads
        </Link>
      </div>
    );
  return (
    <div>
      {title ?? <h2 className="text-xl font-bold">Start a thread</h2>}
      {/* Pulled left so the first picker's words line up with the title above it. */}
      <div className="mt-1 mb-2 -ml-2 flex items-center">
        <Picker
          icon={<GitBranch size={14} />}
          value={place}
          options={PLACES}
          onChange={(place) => edit({ place })}
          fullLabel
        />
        {list.length > 0 && (
          <Picker
            key={place}
            icon={<span className="opacity-70">{fresh ? 'from' : 'on'}</span>}
            value={fresh ? from : path}
            options={list}
            onChange={(id) => edit(fresh ? { from: id } : { path: id })}
            search={fresh ? 'Search branches' : 'Search worktrees'}
            menuClass="-left-32 sm:left-0"
          />
        )}
        <VisibilityPicker value={visibility} onChange={(visibility) => edit({ visibility })} />
        <GithubPicker />
      </div>
      <div className="mb-2 flex items-center gap-1.5 text-xs text-muted-foreground">
        <FolderGit2 size={12} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          New thread in <b className="text-foreground">#{channel.name}</b>.
        </span>
        {codexReady && (
          <Picker
            icon={<Sparkles size={14} />}
            value={agent}
            options={AGENTS}
            onChange={(agent) => edit({ agent: agent as Thread['agent'] })}
            menuClass="right-0"
            fullLabel
          />
        )}
        <Link
          to="/c/$channelId"
          params={{ channelId }}
          className="rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
        >
          Cancel
        </Link>
      </div>
      {codex && !codexReady && (
        <p className="mb-2 text-xs text-muted-foreground">
          Codex is unavailable.{' '}
          <button type="button" onClick={() => edit({ agent: 'claude' })} className="text-primary underline">
            Switch to Claude
          </button>
        </p>
      )}
      {setup && (
        <p role="alert" className="mb-2 text-sm text-red-600">
          {setup.error}
        </p>
      )}
      <Composer
        clearOnSend={false}
        autoFocus
        agent={agent}
        blocked={codex && !codexReady}
        placeholder={`What should ${agentName(agent)} work on?`}
        value={draft}
        onChange={(change) => edit(change(draftOf(draftId)))}
        settings={settings}
        onSettings={(settings) => edit(codex ? { codexSettings: settings } : { settings })}
        commands={commands}
        onSend={async (message, settings) => {
          const where = fresh ? { from } : { path };
          const body = { channelId, visibility, ...where, ...message, ...settings, agent };
          const thread = await startFromDraft(router.history, draftId, body);
          if (thread)
            void router.navigate({
              to: '/c/$channelId/t/$threadId',
              params: { channelId, threadId: thread.id },
              replace: true,
            });
        }}
      />
    </div>
  );
}

// A moment as a short date and time.
const moment = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
export const when = (at: number) => moment.format(at);

// Pins the thread to the top of the list for everyone, or unpins it. Big enough for a finger.
export function PinButton({ thread, className = '' }: { thread: Thread; className?: string }) {
  const pinned = thread.pinnedAt !== null;
  const label = pinned ? 'Unpin' : 'Pin to the top of the list';
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => void pinThread(thread.id, !pinned).catch(() => {})}
      className={`grid size-9 shrink-0 place-items-center rounded-md hover:bg-muted ${
        pinned ? 'text-primary' : 'text-muted-foreground hover:text-foreground'
      } ${className}`}
    >
      <Pin size={16} className={pinned ? 'fill-current' : ''} />
    </button>
  );
}

// How each state of an MCP server reads, and the color of its dot.
const MCP_STATES: Record<McpServer['status'], { text: string; dot: string }> = {
  connected: { text: 'Connected', dot: 'bg-emerald-500' },
  failed: { text: 'Failed', dot: 'bg-rose-500' },
  'needs-auth': { text: 'Needs sign-in', dot: 'bg-amber-500' },
  pending: { text: 'Connecting', dot: 'bg-muted-foreground' },
  disabled: { text: 'Off', dot: 'bg-muted-foreground' },
};

// Tries the MCP servers that failed in the thread's Claude process again, and lists how each one is doing then.
// One that is down takes up to 30 seconds to give up, so the list waits for all of them.
export function McpButton({ thread }: { thread: Thread }) {
  const [open, setOpen] = useState(false);
  const [servers, setServers] = useState<McpServer[] | null | undefined>();
  const [error, setError] = useState('');
  const reconnect = () => {
    setOpen(true);
    setServers(undefined);
    setError('');
    reconnectMcp(thread.id).then(setServers, (err: Error) => setError(err.message));
  };
  const waiting = servers === undefined && !error;
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        aria-label="Reconnect MCP servers"
        title="Reconnect MCP servers"
        onClick={reconnect}
        className="grid size-9 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <Plug size={16} />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute top-full right-0 z-50 mt-1 w-72 rounded-lg border border-border bg-card p-3 text-sm text-foreground shadow-xl">
            <div className="mb-2 font-semibold">MCP servers</div>
            {waiting && (
              <p className="flex items-center gap-2 text-muted-foreground">
                <LoaderCircle size={14} className="animate-spin" />
                Trying failed servers again…
              </p>
            )}
            {error && <p className="text-rose-500">{error}</p>}
            {servers === null && (
              <p className="text-muted-foreground">
                Claude is not running in this thread right now. Your next message starts it, and it connects to every
                server again.
              </p>
            )}
            <ul className="space-y-1.5">
              {servers?.map((server) => (
                <li key={server.name} title={server.error}>
                  <div className="flex items-center gap-2">
                    <span className={`size-2 shrink-0 rounded-full ${MCP_STATES[server.status].dot}`} />
                    <span className="min-w-0 flex-1 truncate">{server.name}</span>
                    <span className="text-xs text-muted-foreground">{MCP_STATES[server.status].text}</span>
                  </div>
                  {server.error && <p className="ml-4 truncate text-xs text-rose-500">{server.error}</p>}
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </div>
  );
}

// Runs `then` once a finger has rested on the element for a while. A finger that moves to scroll lets go, as the
// browser cancels its touch. Android asks for its own menu at that moment, which starts it right away instead,
// and an iPhone gets a timer. The click that ends the press does nothing more.
function useLongPress(then?: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const touching = useRef(false);
  const fired = useRef(false);
  if (!then) return {};
  const release = () => {
    clearTimeout(timer.current);
    touching.current = false;
  };
  const fire = () => {
    release();
    fired.current = true;
    then();
  };
  return {
    onPointerDown: (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;
      touching.current = true;
      fired.current = false;
      timer.current = setTimeout(fire, 450);
    },
    onPointerUp: release,
    onPointerCancel: release,
    onContextMenu: (e: MouseEvent) => {
      if (!touching.current) return;
      e.preventDefault();
      fire();
    },
    onClickCapture: (e: MouseEvent) => {
      if (!fired.current) return;
      fired.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}

type ThreadRowProps = {
  thread: Thread;
  // Whether it is ticked, while threads are being picked to delete. Undefined the rest of the time.
  picked?: boolean;
  // Ticks the thread or takes the tick off. A long press starts the picking with it, where that can happen.
  onPick?: (id: string) => void;
};

// One thread in the list. A thread that needs this person stands out. The others stay calm: one that Claude
// is busy in says for how long, and one with nothing new only keeps a hollow dot.
export const ThreadRow = memo(function ThreadRow({ thread: t, picked, onPick }: ThreadRowProps) {
  const me = useMe();
  const unread = useApp((state) => state.unread[t.id]);
  // Claude's side needs this person. A tag in the chat makes the row stand out the same way.
  const flagged = useApp((state) => needsYou(t, state.seen, me.id));
  const loud = flagged || unread?.tagged;
  const calm = !flagged && !t.since;
  const stopped = t.status === 'done' || t.status === 'failed';
  const pinned = t.pinnedAt !== null;
  const unsent = hasContent(useDraft(t.id));
  // Only whoever started it can delete it.
  const mine = t.createdBy === me.id;
  const [deleting, setDeleting] = useState(false);
  // While threads are picked, a click ticks one of this person's own instead of opening it. Nothing else can be
  // done to a row then.
  const picking = picked !== undefined;
  const swipes = mine && !picking;
  const hover = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(hover.current), [t.id]);
  // It stays on while picking, where a long press ticks like a tap: the click that ends the press that started
  // the picking must not take the tick off again.
  const press = useLongPress(mine && onPick ? () => onPick(t.id) : undefined);
  // Cmd or Ctrl held deletes at once. Should that fail, it asks after all.
  const trash = (e: MouseEvent) =>
    e.metaKey || e.ctrlKey ? void deleteThread(t.id).catch(() => setDeleting(true)) : setDeleting(true);
  return (
    // On a touch screen, swiping the row left shows Delete: the row scrolls sideways and snaps open or shut, so the
    // browser does the dragging. With a mouse, a trash button shows on hover instead.
    <div
      className={`group relative ${swipes ? 'flex snap-x snap-mandatory overflow-x-hidden overscroll-x-contain [scrollbar-width:none] pointer-coarse:overflow-x-auto' : ''}`}
    >
      <Link
        to="/c/$channelId/t/$threadId"
        params={{ channelId: t.channelId, threadId: t.id }}
        {...press}
        onMouseEnter={() => {
          if (!picking) hover.current = setTimeout(() => prefetchThread(t), 60);
        }}
        onMouseLeave={() => clearTimeout(hover.current)}
        onFocus={(e) => {
          if (!picking && e.currentTarget.matches(':focus-visible')) prefetchThread(t);
        }}
        onClick={(e) => {
          if (!picking) return;
          e.preventDefault();
          if (mine) onPick?.(t.id);
        }}
        // Without this an iPhone answers a long press with a preview of the link.
        className={`block w-full shrink-0 snap-start border-b border-border px-3.5 py-3 [-webkit-touch-callout:none] hover:bg-muted ${picking && !mine ? 'opacity-40' : ''}`}
        activeProps={{ className: picking ? '' : 'bg-muted' }}
        inactiveProps={{ className: loud || picked ? 'bg-primary/[0.07]' : '' }}
      >
        <span className={`flex items-center gap-2 ${pinned ? 'pr-8' : ''}`}>
          {picking && mine ? (
            <span
              className={`grid size-4 shrink-0 place-items-center rounded border ${picked ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/50 bg-card'}`}
            >
              {picked && <Check size={12} strokeWidth={3} />}
            </span>
          ) : calm ? (
            <span className="size-2 shrink-0 rounded-full border border-muted-foreground/50" />
          ) : (
            <StatusDot status={t.status} />
          )}
          <span
            className={`min-w-0 flex-1 truncate ${loud || unread?.count ? 'font-semibold' : 'font-medium text-foreground/70'}`}
          >
            {t.title}
          </span>
          {Boolean(unread?.count) && (
            <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
              <MessagesSquare size={13} />
              <UnreadBadge unread={unread} />
            </span>
          )}
          {unsent && (
            <span title="You have a reply here that is not sent yet" className="shrink-0 text-amber-600">
              <SquarePen size={12} />
            </span>
          )}
          <PrivateMark visibility={t.visibility} />
          {t.automationId && (
            <span
              title="Started by an automation"
              className="flex shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
            >
              <Clock size={11} />
              Auto
            </span>
          )}
        </span>
        <span className="mt-1.5 flex items-center gap-2 text-xs text-muted-foreground">
          <AvatarStack ids={t.people} />
          {/* The branch the thread was last on. Nothing when it was on no branch. */}
          <span className="flex min-w-0 flex-1 items-center gap-1">
            {t.branch && <GitBranch size={12} className="shrink-0" />}
            <span className="truncate font-mono">{t.branch}</span>
          </span>
          {/* What state it is in, in words, unless it just sits there finished. */}
          <span className={`shrink-0 ${calm ? '' : `font-medium ${statusColor(t.status)}`}`}>
            {t.since && <Elapsed from={t.since} label={statusLabel(t.status)} />}
            {t.status === 'needs' && (flagged ? 'Needs you' : statusLabel(t.status))}
            {stopped && (flagged || t.status === 'failed') && `${statusLabel(t.status)} · `}
            {stopped && when(t.updatedAt)}
          </span>
        </span>
      </Link>
      {/* A pinned thread can be unpinned right in the list. The buttons lie on the row: a link cannot hold one. */}
      <div className="absolute top-1 right-1.5 flex">
        {/* Shows on every row of this person's while Cmd or Ctrl is held, as a click deletes then. */}
        {swipes && (
          <button
            type="button"
            aria-label="Delete thread"
            title="Delete thread (hold ⌘ or Ctrl to skip asking)"
            onClick={trash}
            className="grid size-9 place-items-center rounded-md bg-muted text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-rose-600 focus-visible:opacity-100 held:bg-rose-600 held:text-white held:opacity-100 pointer-coarse:hidden"
          >
            <Trash2 size={16} />
          </button>
        )}
        {pinned && !picking && <PinButton thread={t} />}
      </div>
      {swipes && (
        <button
          type="button"
          // Shuts the row again, so it is closed whether the thread is deleted or not.
          onClick={(e) => {
            e.currentTarget.parentElement!.scrollTo({ left: 0, behavior: 'smooth' });
            setDeleting(true);
          }}
          className="hidden w-20 shrink-0 snap-end bg-rose-600 text-sm font-medium text-white pointer-coarse:block"
        >
          Delete
        </button>
      )}
      {deleting && <DeleteThreads threads={[t]} onClose={() => setDeleting(false)} />}
    </div>
  );
});

const BUTTON = 'rounded-md border border-border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-50';
export const DANGER =
  'rounded-md bg-rose-600 px-3 py-1.5 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50';

type DeleteThreadsProps = { threads: Thread[]; onClose: () => void; onDeleted?: () => void };

// Asks once before one or more threads are deleted for good, then deletes them all together. `onClose` runs when
// they are kept, `onDeleted` once all are gone. The server tells every screen of each one it deletes, and the
// thread is gone from them. One that could not be deleted stays, and the box says why.
export function DeleteThreads({ threads, onClose, onDeleted }: DeleteThreadsProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const one = threads.length === 1;
  const confirm = async () => {
    setBusy(true);
    const done = await Promise.allSettled(threads.map((t) => deleteThread(t.id)));
    const failed = done.flatMap((d) => (d.status === 'rejected' ? [(d.reason as Error).message] : []));
    if (!failed.length) return onDeleted?.();
    setBusy(false);
    setError(one ? failed[0] : `${failed.length} could not be deleted: ${failed[0]}`);
  };
  const trees = threads.some((t) => t.path);
  return (
    <Popup title={one ? 'Delete this thread?' : `Delete ${threads.length} threads?`}>
      <p className="text-sm break-words text-muted-foreground">
        {one ? `“${threads[0].title}” and everything in it` : 'They and everything in them'} will be deleted for good,
        for everyone.
        {trees &&
          (one
            ? ' Its worktree and branch go too, with any changes in them, unless another thread still works there.'
            : ' Their worktrees and branches go too, with any changes in them, unless another thread still works there.')}
      </p>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      <div className="flex justify-end gap-2">
        <button type="button" autoFocus className={BUTTON} onClick={onClose}>
          {one ? 'Keep it' : 'Keep them'}
        </button>
        <button type="button" disabled={busy} className={DANGER} onClick={() => void confirm()}>
          {busy ? 'Deleting…' : one ? 'Delete' : `Delete ${threads.length}`}
        </button>
      </div>
    </Popup>
  );
}

// A new name, typed by hand.
function RenameThread({ thread, onClose }: { thread: Thread; onClose: () => void }) {
  const [title, setTitle] = useState(thread.title);
  const [error, setError] = useState('');
  return (
    <Popup title="Rename this thread">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          renameThread(thread.id, title).then(onClose, (err: Error) => setError(err.message));
        }}
      >
        <input
          autoFocus
          aria-label="Name"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="w-full rounded-md border border-border bg-card px-2.5 py-1.5 text-base outline-none focus:border-primary md:text-sm"
        />
        {error && <p className="text-sm text-rose-500">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className={BUTTON} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={!title.trim()} className={`${BUTTON} bg-primary text-primary-foreground`}>
            Save
          </button>
        </div>
      </form>
    </Popup>
  );
}

// What whoever started a thread can do with it, besides who sees it: rename it, have Claude name it again, and
// delete it. Everyone else does not get the menu.
export function ThreadMenu({ thread }: { thread: Thread }) {
  const me = useMe();
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState<'rename' | 'delete' | null>(null);
  const [naming, setNaming] = useState(false);
  const [error, setError] = useState('');
  if (thread.createdBy !== me.id) return null;
  const ask = (what: 'rename' | 'delete') => {
    setOpen(false);
    setAsking(what);
  };
  // The menu stays open while Claude thinks of a name, and closes once the new name shows.
  const rename = () => {
    setNaming(true);
    setError('');
    retitleThread(thread.id)
      .then(
        () => setOpen(false),
        (err: Error) => setError(err.message),
      )
      .finally(() => setNaming(false));
  };
  const row =
    'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted disabled:opacity-50';
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        aria-label="More"
        title="More"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="grid size-9 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <MoreHorizontal size={16} />
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute top-full right-0 z-50 mt-1 w-56 rounded-lg border border-border bg-card p-1 text-foreground shadow-xl">
            <button type="button" className={row} onClick={() => ask('rename')}>
              <SquarePen size={15} className="text-muted-foreground" />
              Rename
            </button>
            {thread.agent !== 'codex' && (
              <button type="button" className={row} disabled={naming} onClick={rename}>
                {naming ? (
                  <LoaderCircle size={15} className="animate-spin text-muted-foreground" />
                ) : (
                  <Sparkles size={15} className="text-muted-foreground" />
                )}
                {naming ? 'Thinking of a name…' : 'New name from Claude'}
              </button>
            )}
            <button type="button" className={`${row} text-rose-600`} onClick={() => ask('delete')}>
              <Trash2 size={15} />
              Delete
            </button>
            {error && <p className="px-2 py-1 text-xs text-rose-500">{error}</p>}
          </div>
        </>
      )}
      {asking === 'rename' && <RenameThread thread={thread} onClose={() => setAsking(null)} />}
      {asking === 'delete' && <DeleteThreads threads={[thread]} onClose={() => setAsking(null)} />}
    </div>
  );
}

// How many chat messages are new to the person. It takes the app's main color and an @ when one tags them.
export function UnreadBadge({ unread }: { unread?: Unread }) {
  if (!unread?.count) return null;
  return (
    <span
      title={unread.tagged ? 'Someone tagged you in the chat' : 'New in the chat'}
      className={`shrink-0 rounded-full px-1.5 text-xs font-semibold tabular-nums ${
        unread.tagged ? 'bg-primary text-primary-foreground' : 'bg-foreground/70 text-background'
      }`}
    >
      {unread.tagged && '@'}
      {unread.count}
    </span>
  );
}

// A row of choices where one is picked. `after` goes behind the name of a choice.
type SegmentsProps<T extends string> = {
  value: T;
  onChange: (id: T) => void;
  options: { id: T; name: string; after?: ReactNode }[];
};
export function Segments<T extends string>({ value, onChange, options }: SegmentsProps<T>) {
  return (
    <span className="inline-flex shrink-0 rounded-lg bg-muted p-0.5">
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={value === option.id}
          onClick={() => onChange(option.id)}
          className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-sm"
        >
          {option.name}
          {option.after}
        </button>
      ))}
    </span>
  );
}

// How many rows a short part of the thread list shows. The rest is scrolled to.
const SHOWN = 3;

// Ends a box right above the row after the last one that shows, however tall the rows are.
function cutOff(box: HTMLDivElement | null) {
  const next = box?.children[SHOWN];
  if (box) box.style.maxHeight = next instanceof HTMLElement ? `${next.offsetTop}px` : '';
}

type SectionProps = {
  title: string;
  count: number;
  startFolded?: boolean;
  short?: boolean;
  action?: ReactNode;
  children: ReactNode;
};

// One part of the thread list, under a header that says how many are in it and folds it away. A short one
// stays as tall as its first rows and scrolls on its own, so it never pushes the parts below it far down.
// What is folded is not kept: a reload brings back how each part starts.
export function Section({ title, count, startFolded = false, short, action, children }: SectionProps) {
  const [folded, setFolded] = useState(startFolded);
  return (
    <>
      <div className="flex items-center border-b border-border bg-muted/40 pr-1.5">
        <button
          type="button"
          aria-expanded={!folded}
          onClick={() => setFolded(!folded)}
          className="flex flex-1 items-center gap-1 px-3 py-2 text-xs font-medium tracking-wide text-muted-foreground uppercase"
        >
          {folded ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          {title} ({count})
        </button>
        {action}
      </div>
      {/* Measured on every render, as rows come and go: React calls a ref again when it is a new function, which
          this one is each time. `relative` makes the rows count their place from the box. */}
      {!folded && short && (
        <div ref={(box) => cutOff(box)} className="relative overflow-y-auto bg-muted/40">
          {children}
        </div>
      )}
      {!folded && !short && children}
    </>
  );
}

// The threads this person began in a repository and has not sent yet. A row opens one again where it was
// left, and its button throws it away.
export function DraftRows({ channelId }: { channelId: string }) {
  const drafts = useDrafts((state) => state.drafts);
  const setups = useApp((state) => state.setups);
  return draftsIn(drafts, channelId).map(([id, draft]) => {
    const setup = setups[id];
    const pending = setup && 'startedAt' in setup;
    return (
      <div key={id} className="relative">
        <Link
          to="/c/$channelId/new/{-$draftId}"
          params={{ channelId, draftId: id }}
          className="block border-b border-border py-3 pr-12 pl-3.5 hover:bg-muted"
          activeProps={{ className: 'bg-muted' }}
        >
          <span className="flex items-center gap-2">
            <SquarePen size={13} className="shrink-0 text-amber-600" />
            <span className="min-w-0 flex-1 truncate font-medium">
              {draft.text.trim().split('\n')[0] || 'New thread'}
            </span>
          </span>
          <span className="mt-1.5 block text-xs text-muted-foreground">
            {pending ? <SetupProgress setup={setup} /> : setup ? 'Setup failed · Open to retry' : 'Not sent yet'}
            {!pending && attachedTo(draft) > 0 && ` · ${attachedTo(draft)} attached`}
          </span>
        </Link>
        {!pending && (
          <button
            type="button"
            aria-label="Discard draft"
            title="Discard draft"
            onClick={() => {
              clearSetup(id);
              dropDraft(id);
            }}
            className="absolute top-1 right-1.5 grid size-9 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X size={16} />
          </button>
        )}
      </div>
    );
  });
}

// A box on top of the page that has to be answered before anything else. It closes with its own buttons only.
export function Popup({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={id}
      className="fixed inset-0 z-50 grid place-items-center bg-black/50 p-4"
    >
      <div className="w-full max-w-sm space-y-3 rounded-xl border border-border bg-card p-5 shadow-xl">
        <h3 id={id} className="font-semibold">
          {title}
        </h3>
        {children}
      </div>
    </div>
  );
}

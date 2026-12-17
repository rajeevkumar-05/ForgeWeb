import {
  ArrowRight,
  Braces,
  Check,
  ChevronRight,
  CircleDot,
  Code2,
  Database,
  GitBranch,
  Globe2,
  KeyRound,
  LockKeyhole,
  Network,
  Search,
  ShieldCheck,
  Sparkles,
  TerminalSquare,
  WandSparkles,
  Workflow,
  Zap,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType, type FormEvent } from "react";
import { AnimatePresence, motion } from "motion/react";
import { gsap } from "gsap";
import BorderGlow from "./components/react-bits/BorderGlow";
import ScrollStack, { ScrollStackItem } from "./components/react-bits/ScrollStack";
import { MorphingSigil } from "./components/MorphingSigil";
import { KineticStatement } from "./components/KineticStatement";
import { LanguageShowcase } from "./components/LanguageShowcase";
import SiteNav from "./components/SiteNav";
import BuildProposal from "./components/BuildProposal";
import ProjectLibrary from "./components/ProjectLibrary";
import { ProviderStatus } from "./components/ProviderStatus";
import FloatingLines from "./components/react-bits/FloatingLines";
import { BuildWaitTimeoutError, confirmBuild, createBuild, waitForBuild, type BuildResponse } from "./lib/forgeweb-api";

const floatingLinesGradient = ["#50c7f0", "#000000", "#0ac0e0"];

const quickPrompts = [
  { label: "Inventory", prompt: "Build an inventory CRUD website with item name, SKU (unique), quantity (integer, min 0) and price (number, min 0)." },
  { label: "Student records", prompt: "Build a student management system with student name, USN (unique), branch and fees (number, min 0)." },
  { label: "Library", prompt: "Build a library CRUD website. Books: title, ISBN (unique), author; Members: name, email (unique), joining date." },
];

const buildStages = [
  { label: "Master spec", detail: "18 requirements mapped", icon: Braces },
  { label: "Secure build", detail: "42 files generated", icon: Code2 },
  { label: "Review graph", detail: "156 relations indexed", icon: Network },
  { label: "Validation", detail: "37 checks passed", icon: ShieldCheck },
];

function visibleBuildStage(build: BuildResponse): number {
  if (build.status === "completed" || build.status === "validating") return 3;
  if (build.status === "reviewing") return 2;
  if (build.status === "planning" || build.status === "awaiting_confirmation" || build.status === "generating") return 1;
  if (build.status === "specifying") return 0;
  return -1;
}

function visibleBuildDetail(build: BuildResponse): string {
  if (build.status === "completed" || build.status === "failed" || build.status === "needs_context") return build.stageDetail;
  if (build.status === "queued" || build.status === "specifying") return `Master spec — ${build.stageDetail}`;
  if (build.status === "awaiting_confirmation") return `Architecture ready — ${build.stageDetail}`;
  if (build.status === "planning" || build.status === "generating") return `Secure build — ${build.stageDetail}`;
  if (build.status === "reviewing") return `Review graph — ${build.stageDetail}`;
  return `Validation — ${build.stageDetail}`;
}

const apiExamples = [
  { name: "Open-Meteo", category: "Weather", auth: "No key", cors: "CORS" },
  { name: "REST Countries", category: "Geography", auth: "No key", cors: "CORS" },
  { name: "Art Institute", category: "Art & Design", auth: "No key", cors: "CORS" },
  { name: "Frankfurter", category: "Exchange", auth: "No key", cors: "CORS" },
];

function BrandMark() {
  return (
    <a href="#top" className="group flex items-center gap-2.5" aria-label="ForgeWeb home">
      <img className="brand-mark-logo" src="/forgeweb-logo-gold.png" alt="" aria-hidden="true" />
      <span className="text-[15px] font-semibold text-white">ForgeWeb</span>
    </a>
  );
}

function Hero() {
  const [prompt, setPrompt] = useState(quickPrompts[0].prompt);
  const [stage, setStage] = useState(-1);
  const [running, setRunning] = useState(false);
  const [build, setBuild] = useState<BuildResponse | null>(null);
  const buildArea=useRef<HTMLDivElement>(null);
  const [buildAreaHeight,setBuildAreaHeight]=useState(240);
  const [projectRefreshToken, setProjectRefreshToken] = useState(0);
  const [statusDetail, setStatusDetail] = useState("Ready — your prompt becomes a versioned specification before code is generated.");
  const activeStage = buildStages[Math.max(stage, 0)];
  const ActiveStageIcon = activeStage.icon;

  const launchDemo = async (event: FormEvent) => {
    event.preventDefault();
    if (running) return;

    setRunning(true);
    setBuildAreaHeight(Math.max(240,buildArea.current?.getBoundingClientRect().height??0));
    setStage(-1);
    setStatusDetail("Master spec — submitting the idea to the private build workspace…");
    window.requestAnimationFrame(()=>buildArea.current?.scrollIntoView({behavior:'smooth',block:'start'}));
    try {
      const created = await createBuild(prompt);
      setBuild(created);
      const completed = await waitForBuild(created.id, (build) => {
        setBuild(build);
        setStage(visibleBuildStage(build));
        setStatusDetail(visibleBuildDetail(build));
      });
      if (completed.status === "failed" || completed.status === "needs_context") {
        throw new Error(completed.error?.message ?? completed.stageDetail);
      }
      setBuild(completed);
      setProjectRefreshToken((value) => value + 1);
      if (completed.status === "awaiting_confirmation") {
        setStage(1);
        setStatusDetail("Architecture ready — review the requirements and confirm before any source is generated.");
      } else {
        setStage(3);
        setStatusDetail(completed.stageDetail);
      }
    } catch (error) {
      if (!(error instanceof BuildWaitTimeoutError)) setStage(-1);
      setStatusDetail(error instanceof BuildWaitTimeoutError ? error.message : error instanceof Error ? `Build stopped — ${error.message}` : "Build stopped unexpectedly.");
    } finally {
      setRunning(false);
    }
  };

  const confirmProposal = async () => {
    if (!build || running || build.status !== "awaiting_confirmation") return;
    setRunning(true);
    setStatusDetail("Secure build — requirements confirmed; starting frontend and backend generation…");
    try {
      const confirmed = await confirmBuild(build.id);
      setBuild(confirmed);
      const completed = await waitForBuild(confirmed.id, (progress) => {
        setBuild(progress);
        setStage(visibleBuildStage(progress));
        setStatusDetail(visibleBuildDetail(progress));
      });
      if (completed.status === "failed" || completed.status === "needs_context") {
        throw new Error(completed.error?.message ?? completed.stageDetail);
      }
      setBuild(completed);
      setProjectRefreshToken((value) => value + 1);
      if (completed.status === "awaiting_confirmation") {
        setStage(1);
        setStatusDetail(completed.error?.message ?? completed.stageDetail);
        return;
      }
      setStage(3);
      setStatusDetail(completed.stageDetail);
    } catch (error) {
      setStatusDetail(error instanceof BuildWaitTimeoutError ? error.message : error instanceof Error ? `Build stopped — ${error.message}` : "Build stopped unexpectedly.");
    } finally {
      setRunning(false);
    }
  };

  const updateResumedBuild = async (updated:BuildResponse) => {
    setBuild(updated);setStatusDetail(updated.stageDetail);
    if(updated.status!=='generating')return;
    setRunning(true);
    try{
      await waitForBuild(updated.id,progress=>{setBuild(progress);setStage(visibleBuildStage(progress));setStatusDetail(visibleBuildDetail(progress));});
      setProjectRefreshToken(value=>value+1);
    }catch(error){setStatusDetail(error instanceof Error?error.message:'Could not monitor resumed build. Saved progress is retained.');}
    finally{setRunning(false);}
  };

  const openSavedProject = (savedBuild: BuildResponse) => {
    setBuild(savedBuild);
    setStage(visibleBuildStage(savedBuild));
    setStatusDetail(savedBuild.status === "completed" ? `Saved project opened — ${savedBuild.stageDetail}` : visibleBuildDetail(savedBuild));
  };

  const startNewChat = () => {
    setPrompt("");
    setBuild(null);
    setStage(-1);
    setRunning(false);
    setStatusDetail("New project — describe the customer application you want ForgeWeb to generate.");
    window.setTimeout(() => {
      const composer = document.querySelector<HTMLTextAreaElement>("#product-prompt");
      composer?.scrollIntoView({ behavior: "smooth", block: "center" });
      composer?.focus();
    }, 80);
  };

  const editPromptFromProposal = () => {
    const composer = document.querySelector<HTMLTextAreaElement>("#product-prompt");
    composer?.scrollIntoView({ behavior: "smooth", block: "center" });
    window.setTimeout(() => {
      composer?.focus();
      composer?.setSelectionRange(composer.value.length, composer.value.length);
    }, 350);
  };

  return (
    <section id="top" className="hero-immersive">
      <div className="hero-waves-overlay" aria-hidden="true" />
      <SiteNav
        logo="/forgeweb-logo-gold.png"
        logoAlt="ForgeWeb gold FW monogram"
        items={[
          { label: "Home", href: "#top" },
          { label: "System", href: "#system" },
          { label: "Languages", href: "#languages" },
          { label: "Graph", href: "#graph" },
          { label: "APIs", href: "#integrations" },
        ]}
      />
      <ProjectLibrary activeProjectId={build?.projectId} refreshToken={projectRefreshToken} onOpen={openSavedProject} onNewChat={startNewChat} />
      <div className="hero-sigil-wrap" aria-hidden="true"><MorphingSigil /></div>
      <div className="hero-content relative z-10 mx-auto flex w-full max-w-[1180px] items-center justify-center px-5 pb-24 pt-32 sm:px-8 sm:pt-36 lg:px-12">
        <div className="hero-center w-full text-center">
          <motion.div
            className="hero-badge mb-5 inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/[0.07] px-3 py-1.5 text-xs font-medium text-white shadow-sm"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4, ease: "easeOut" }}
          >
            <Sparkles className="size-3.5 text-acid" />
            Intelligence you can inspect
          </motion.div>
          <h1 className="sr-only">ForgeWeb secure full-stack application builder</h1>
          <KineticStatement />
          <p className="hero-support-copy mx-auto mt-5 max-w-2xl text-pretty text-base leading-7 text-white/68 sm:text-lg">
            ForgeWeb turns a rough brief into a secure full-stack app—then maps every requirement, file, test, and decision so you can trust what shipped.
          </p>

          <BorderGlow
            edgeSensitivity={32}
            glowColor="280 90 72"
            backgroundColor="#120F17"
            borderRadius={24}
            glowRadius={36}
            glowIntensity={0.8}
            coneSpread={25}
            animated={false}
            alwaysOn
            colors={["#c084fc", "#f472b6", "#38bdf8"]}
            className="hero-chat-shell mx-auto mt-8 w-full max-w-4xl text-left"
          >
            <form onSubmit={launchDemo} className="hero-chat-form">
              <div className="hero-chat-header">
                <div className="hero-chat-label"><span /> Ask ForgeWeb</div>
                <div className="hero-chat-security"><LockKeyhole className="size-3" /> Private build workspace</div>
              </div>
              <label className="sr-only" htmlFor="product-prompt">Describe your application</label>
              <textarea
                id="product-prompt"
                rows={4}
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                className="hero-chat-input"
                placeholder="Build an inventory CRUD website with name, SKU (unique), quantity and price…"
              />
              <div className="hero-chat-actions">
                <div className="flex flex-wrap gap-1.5">
                  {quickPrompts.map((item) => (
                    <button
                      type="button"
                      key={item.label}
                      onClick={() => setPrompt(item.prompt)}
                      className="hero-chat-chip"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <button type="submit" className="button button-acid shrink-0" disabled={running || prompt.trim().length < 12}>
                  {running ? "Forging…" : "Forge this idea"}
                  {running ? <CircleDot className="size-4 animate-pulse" /> : <ArrowRight className="size-4" />}
                </button>
              </div>
              <div className="hero-build-status" aria-live="polite">
                <div className="hero-build-status-copy">
                  <span className="hero-build-status-icon"><ActiveStageIcon className="size-3.5" /></span>
                  <span>
                    {statusDetail}
                  </span>
                </div>
                <div className="hero-build-progress" aria-hidden="true">
                  {buildStages.map((item, index) => (
                    <i className={index <= stage ? "is-complete" : ""} key={item.label} />
                  ))}
                </div>
              </div>
              <ProviderStatus refreshKey={stage} />
            </form>
          </BorderGlow>
          <div className="hero-trust-row mt-5 flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-xs text-white/55">
            <span className="flex items-center gap-1.5"><ShieldCheck className="size-3.5" /> Security gates included</span>
            <span className="flex items-center gap-1.5"><GitBranch className="size-3.5" /> Git-native history</span>
            <span className="flex items-center gap-1.5"><KeyRound className="size-3.5" /> Managed or BYOK</span>
          </div>
          <div ref={buildArea} data-testid="build-workspace" style={{scrollMarginTop:24,minHeight:running?buildAreaHeight:undefined}} aria-busy={running}>
            {(running || build) && <div role="status" className="hero-build-status"><span>{statusDetail}</span></div>}
            <BuildProposal build={build} busy={running} onConfirm={confirmProposal} onEditPrompt={editPromptFromProposal} onBuildUpdated={(updated) => { void updateResumedBuild(updated); }} onProjectUpdated={() => setProjectRefreshToken((value) => value + 1)} />
          </div>
        </div>
      </div>
      <div className="hero-scroll-cue"><span>SCROLL TO TRACE THE SYSTEM</span><i /></div>
    </section>
  );
}

function SignalBar() {
  return (
    <section className="border-y border-white/[0.08] bg-[#090b0c]" aria-label="Platform signals">
      <div className="mx-auto grid max-w-[1400px] divide-y divide-white/[0.08] px-5 sm:px-8 md:grid-cols-4 md:divide-x md:divide-y-0 lg:px-12">
        {[
          ["01", "Approved spec", "No generation before intent is clear."],
          ["02", "Secure sandbox", "Every build runs inside strict limits."],
          ["03", "Living graph", "Code and decisions stay connected."],
          ["04", "Evidence export", "Tests, security, and provenance included."],
        ].map(([index, title, copy]) => (
          <div className="py-6 md:px-6 md:first:pl-0 md:last:pr-0" key={index}>
            <p className="font-mono text-[10px] text-acid/70">/{index}</p>
            <p className="mt-2 text-sm font-semibold text-white">{title}</p>
            <p className="mt-1 text-pretty text-xs leading-5 text-white/45">{copy}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function SystemSection() {
  const features = [
    {
      icon: WandSparkles,
      eyebrow: "CLARIFY",
      title: "It asks before it assumes.",
      copy: "A guided conversation turns your rough idea into a versioned master spec—with roles, data, flows, and security choices you can approve.",
    },
    {
      icon: Workflow,
      eyebrow: "ORCHESTRATE",
      title: "One build. Specialist stages.",
      copy: "Planning, architecture, code, tests, and security run as durable jobs with checkpoints, transparent progress, and bounded repair loops.",
    },
    {
      icon: ShieldCheck,
      eyebrow: "PROVE",
      title: "Success requires evidence.",
      copy: "ForgeWeb only marks a build complete when compilation, tests, security checks, graph integrity, and documentation meet the release gate.",
    },
  ];

  return (
    <section id="system" className="bg-[#090b0c] py-24 text-white sm:py-32">
      <div className="mx-auto max-w-[1400px] px-5 sm:px-8 lg:px-12">
        <div className="grid gap-8 lg:grid-cols-[0.8fr_1.2fr] lg:items-end">
          <div>
            <p className="eyebrow"><Zap className="size-3.5" /> A better generation loop</p>
            <h2 className="mt-5 max-w-xl text-balance text-4xl font-semibold leading-tight text-white sm:text-6xl">From vague request to accountable software.</h2>
          </div>
          <p className="max-w-lg text-pretty text-base leading-7 text-white/52 lg:ml-auto">
            Most generators stop at files. ForgeWeb keeps the chain of intent intact—from your first sentence to the exact commit you export.
          </p>
        </div>

        <ScrollStack className="mt-16">
          {features.map((feature, index) => {
            const Icon = feature.icon;
            return (
              <ScrollStackItem key={feature.title} className={`scroll-stack-theme-${index + 1}`}>
                <div className="scroll-stack-number">0{index + 1}</div>
                <div className="scroll-stack-icon"><Icon /></div>
                <div className="scroll-stack-copy">
                  <p>{feature.eyebrow}</p>
                  <h3>{feature.title}</h3>
                  <span>{feature.copy}</span>
                </div>
                <div className="scroll-stack-signal">
                  {Array.from({ length: 9 }, (_, signal) => <i style={{ height: `${24 + ((signal * 19 + index * 13) % 72)}%` }} key={signal} />)}
                </div>
              </ScrollStackItem>
            );
          })}
        </ScrollStack>
      </div>
    </section>
  );
}

function GraphCanvas() {
  const root = useRef<HTMLDivElement>(null);
  const [GraphView,setGraphView]=useState<ComponentType|null>(null),[error,setError]=useState('');
  useEffect(()=>{let active=true;const observer=new IntersectionObserver(entries=>{if(entries.some(entry=>entry.isIntersecting)){observer.disconnect();void import('./components/ForgeWebGraph').then(module=>{if(active)setGraphView(()=>module.default);}).catch(()=>{if(active)setError('The 3D viewer could not load. Refresh this page to retry; the rest of ForgeWeb is still available.');});}},{rootMargin:'300px'});if(root.current)observer.observe(root.current);return()=>{active=false;observer.disconnect();};},[]);
  return <div ref={root} className="code-graph-mount">{GraphView?<GraphView/>:error?<p role="alert">{error}</p>:<p role="status">ForgeWeb’s local code graph · loading when in view…</p>}</div>;
}

function GraphSection() {
  return (
    <section id="graph" className="bg-[#090b0c] px-3 py-24 sm:px-5 sm:py-32">
      <div className="mx-auto max-w-[1370px] overflow-hidden rounded-[2rem] border border-white/[0.08] bg-[#101412] px-5 py-16 text-white sm:px-10 sm:py-20 lg:px-16">
        <div className="grid gap-10 lg:grid-cols-[0.72fr_1.28fr] lg:items-center">
          <div>
            <p className="eyebrow !border-white/10 !bg-white/5 !text-acid"><Network className="size-3.5" /> ForgeWeb’s real code graph</p>
            <h2 className="mt-6 text-balance text-4xl font-semibold leading-tight sm:text-6xl">See why every line exists.</h2>
            <p className="mt-6 max-w-md text-pretty text-sm leading-7 text-white/55 sm:text-base">
              Explore ForgeWeb itself in three dimensions. This local Graphify snapshot maps the actual source symbols, dependencies and relationships behind the platform—not an illustrative demo.
            </p>
            <ul className="mt-8 space-y-3 text-sm text-white/72">
              {[
                "Rotate, search and inspect the real source graph",
                "Distinguish extracted facts from inferred relationships",
                "Source metadata only—no keys or customer records",
              ].map((item) => (
                <li className="flex items-center gap-3" key={item}>
                  <span className="grid size-5 place-items-center rounded-full bg-acid text-ink"><Check className="size-3" strokeWidth={3} /></span>
                  {item}
                </li>
              ))}
            </ul>
            <a className="mt-9 inline-flex items-center gap-2 text-sm font-semibold text-acid hover:underline" href="#start">
              Explore the system <ArrowRight className="size-4" />
            </a>
          </div>
          <GraphCanvas />
        </div>
      </div>
    </section>
  );
}

function IntegrationsSection() {
  return (
    <section id="integrations" className="bg-[#090b0c] py-24 text-white sm:py-32">
      <div className="mx-auto max-w-[1400px] px-5 sm:px-8 lg:px-12">
        <div className="grid gap-10 lg:grid-cols-[0.82fr_1.18fr]">
          <div>
            <p className="eyebrow"><Globe2 className="size-3.5" /> API atlas</p>
            <h2 className="mt-5 max-w-lg text-balance text-4xl font-semibold leading-tight text-white sm:text-6xl">The right integration, with the right guardrails.</h2>
            <p className="mt-6 max-w-md text-pretty text-base leading-7 text-white/52">
              A curated discovery layer based on the Public APIs catalog helps ForgeWeb suggest useful services. Every candidate is re-checked for HTTPS, authentication, CORS, terms, and reliability before code is generated.
            </p>
            <a href="https://github.com/public-apis/public-apis" target="_blank" rel="noreferrer" className="mt-7 inline-flex items-center gap-2 text-sm font-semibold text-acid hover:underline">
              View reference catalog <ArrowRight className="size-4" />
            </a>
          </div>
          <div className="rounded-2xl border border-white/[0.09] bg-[#101412] p-3 shadow-sm sm:p-4">
            <div className="flex flex-col gap-3 border-b border-white/[0.08] p-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold text-white"><Database className="size-4 text-acid" /> Suggested integrations</div>
              <div className="flex items-center gap-2 rounded-lg border border-white/[0.08] bg-white/[0.04] px-3 py-2 text-xs text-white/48">
                <Search className="size-3.5" /> Search 40+ categories
              </div>
            </div>
            <div className="mt-3 grid gap-2">
              {apiExamples.map((api, index) => (
                <motion.div
                  key={api.name}
                  className="group flex items-center gap-4 rounded-xl border border-white/[0.04] bg-white/[0.035] p-4 transition-colors duration-150 hover:border-white/15"
                  whileHover={{ x: 3 }}
                  transition={{ duration: 0.15, ease: "easeOut" }}
                >
                  <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[#1a201d] text-acid"><TerminalSquare className="size-4" /></span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <p className="truncate text-sm font-semibold text-white">{api.name}</p>
                      {index === 0 && <span className="rounded-full bg-acid px-2 py-0.5 text-[9px] font-semibold text-ink">MATCH 96%</span>}
                    </div>
                    <p className="mt-1 text-xs text-white/42">{api.category}</p>
                  </div>
                  <div className="hidden items-center gap-1.5 sm:flex">
                    <span className="api-chip"><LockKeyhole className="size-3" /> HTTPS</span>
                    <span className="api-chip">{api.auth}</span>
                    <span className="api-chip">{api.cors}</span>
                  </div>
                  <ChevronRight className="size-4 text-white/35 transition-transform duration-150 group-hover:translate-x-0.5" />
                </motion.div>
              ))}
            </div>
            <div className="mt-3 flex items-center justify-between gap-4 px-3 py-2 text-[11px] text-white/38">
              <span>Catalog is discovery data, not a trust guarantee.</span>
              <span className="font-mono tabular-nums">4 / 1425</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function FinalCta() {
  return (
    <section id="start" className="bg-[#090b0c] px-3 pb-3 sm:px-5 sm:pb-5">
      <div className="relative mx-auto max-w-[1370px] overflow-hidden rounded-[2rem] border border-white/[0.08] bg-[#101412] px-6 py-20 sm:px-12 sm:py-28 lg:px-20">
        <div className="cta-grid absolute inset-0 opacity-35" aria-hidden="true" />
        <div className="relative z-10 grid gap-10 lg:grid-cols-[1fr_auto] lg:items-end">
          <div>
            <p className="font-mono text-xs font-semibold text-acid/70">YOUR NEXT PRODUCT / STARTS HERE</p>
            <h2 className="mt-5 max-w-4xl text-balance text-5xl font-semibold leading-[0.96] text-white sm:text-7xl lg:text-8xl">Build something worth trusting.</h2>
          </div>
          <a href="#product-prompt" className="button button-acid min-w-44 justify-center">
            Open ForgeWeb <ArrowRight className="size-4" />
          </a>
        </div>
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="border-t border-white/[0.07] bg-[#090b0c]">
      <div className="mx-auto flex max-w-[1400px] flex-col gap-6 px-5 py-8 text-xs text-white/42 sm:px-8 md:flex-row md:items-center md:justify-between lg:px-12">
        <BrandMark />
        <p>From idea to verified software.</p>
        <div className="flex gap-5">
          <a className="hover:text-white" href="./docs/PRD.md">PRD</a>
          <a className="hover:text-white" href="./docs/ARCHITECTURE.md">Architecture</a>
          <span>© 2026 ForgeWeb</span>
        </div>
      </div>
    </footer>
  );
}

export default function App() {
  return (
    <AnimatePresence mode="wait">
      <main className="site-shell min-h-dvh font-sans text-white">
        <div className="floating-lines-backdrop" aria-hidden="true">
          <FloatingLines
            linesGradient={floatingLinesGradient}
            lineCount={[4, 4, 4]}
            animationSpeed={1}
            interactive
            bendRadius={5}
            bendStrength={-2}
            mouseDamping={0.03}
            parallax
            parallaxStrength={0.1}
          />
        </div>
        <Hero />
        <SignalBar />
        <SystemSection />
        <LanguageShowcase />
        <GraphSection />
        <IntegrationsSection />
        <FinalCta />
        <Footer />
      </main>
    </AnimatePresence>
  );
}

import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { TopBar } from '../components/TopBar';
import { Toolbar } from '../components/Toolbar';
import { ToolStrip } from '../components/ToolStrip';
import { HelpHover } from '../components/HelpHover';
import { PdfCanvas } from '../components/PdfCanvas';
import { QuantityPanel } from '../components/QuantityPanel';
import { PropertiesPanel } from '../components/PropertiesPanel';
import { ScaleDialog } from '../components/ScaleDialog';
import { SettingsDialog } from '../components/SettingsDialog';
import { PdfAnalysisDialog } from '../components/PdfAnalysisDialog';
import { PrintableReport } from '../components/PrintableReport';
import { OffLineConfirmDialog } from '../components/OffLineConfirmDialog';
import { useStore } from '../store';
import { useProjectsStore } from '../lib/projectsStore';
import { loadAllPdfBytes } from '../lib/pdfStorage';
import { loadPdf } from '../lib/pdf';
import type { PdfDoc } from '../lib/pdf';

function getHint(tool: string): string | null {
  if (tool.startsWith('line:'))
    return (
      'Klikk for knekkpunkter · skriv et tall for eksakt lengde (Tab = vinkel) · ' +
      'Shift tegner fritt · Backspace angrer siste punkt · høyreklikk, dobbeltklikk ' +
      'eller Enter avslutter · Esc avbryter'
    );
  if (tool.startsWith('symbol:')) return 'Klikk på tegningen for å plassere symbolet';
  if (tool === 'calibrate') return 'Klikk to punkter med kjent avstand for å kalibrere målestokken';
  if (tool === 'pan') return 'Dra for å panorere · rull for å zoome';
  if (tool === 'move' || tool === 'copy')
    return 'Velg objekter · klikk et basispunkt · klikk der de skal havne · skriv et tall for eksakt avstand i mm · Shift låser vinkel';
  if (tool === 'split') return 'Klikk på et rør/en kanal for å dele det i to der du klikker';
  if (tool === 'trimextend')
    return (
      'Klikk grensen først, deretter røret/kanalen som skal kuttes eller strekkes · ' +
      'grensen blir stående til Esc · Esc igjen går til Velg'
    );
  if (tool === 'align')
    return (
      'Klikk referanselinja først, deretter det som skal flyttes (rør/kanal eller utstyr) · ' +
      'flyttes vinkelrett inntil, uten rotasjon · referansen blir stående til Esc · Esc igjen går til Velg'
    );
  if (tool === 'tag') return 'Klikk på et rør, en kanal eller en komponent for å merke det';
  if (tool === 'select')
    return (
      'Klikk for å velge · Shift-klikk for flere · dra for gummibånd · høyreklikk på et rør ' +
      'eller en kanal åpner en meny · merket rør med åpen ende: høyreklikk plusset for å fortsette'
    );
  if (tool === 'measure:distance') return 'Klikk to punkter · snapper til strekene i PDF-en (⊥ = vinkelrett) · S slår PDF-snap av/på';
  if (tool === 'measure:area') return 'Klikk punkt for punkt rundt rommet · Enter lukker figuren';
  if (tool === 'annotation:line')
    return (
      'Klikk for knekkpunkter · snapper til endepunkt/midtpunkt/skjæring på andre linjer · Shift tegner fritt ' +
      '(av med vinkellås) · Backspace angrer siste punkt · høyreklikk, dobbeltklikk eller Enter ' +
      'avslutter · Esc avbryter'
    );
  if (tool.startsWith('annotation:')) return 'Klikk og dra – eller klikk, flytt, klikk – for å tegne';
  return null;
}

export default function TilbudEditor() {
  const { projectId, tilbudId } = useParams<{ projectId: string; tilbudId: string }>();

  const project = useProjectsStore((s) => s.projects.find((p) => p.id === projectId));
  const tilbud = useProjectsStore((s) => s.tilbud.find((t) => t.id === tilbudId));
  const saveTilbudSnapshot = useProjectsStore((s) => s.saveTilbudSnapshot);

  const error = useStore((s) => s.error);
  const theme = useStore((s) => s.theme);
  const focusMode = useStore((s) => s.focusMode);
  const toggleFocusMode = useStore((s) => s.toggleFocusMode);
  const tool = useStore((s) => s.tool);
  const lines = useStore((s) => s.lines);
  const symbols = useStore((s) => s.symbols);
  const transitions = useStore((s) => s.transitions);
  const annotations = useStore((s) => s.annotations);
  const scale = useStore((s) => s.scale);
  const lineConfig = useStore((s) => s.lineConfig);
  const fileName = useStore((s) => s.fileName);
  const numPages = useStore((s) => s.numPages);
  const currentPage = useStore((s) => s.currentPage);
  const drawings = useStore((s) => s.drawings);
  const disciplines = useStore((s) => s.disciplines);
  const branches = useStore((s) => s.branches);
  const bends = useStore((s) => s.bends);
  const tags = useStore((s) => s.tags);
  const clamps = useStore((s) => s.clamps);
  const caps = useStore((s) => s.caps);
  const measurements = useStore((s) => s.measurements);
  const symbolConfig = useStore((s) => s.symbolConfig);
  const exportSnapshot = useStore((s) => s.exportSnapshot);
  const importSnapshot = useStore((s) => s.importSnapshot);
  const resetWorkspace = useStore((s) => s.resetWorkspace);
  const attachPdfDocs = useStore((s) => s.attachPdfDocs);
  const setError = useStore((s) => s.setError);

  const loadedTilbudId = useRef<string | null>(null);
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  // Høyre kolonne (mengdeliste + egenskaper) kan skjules for å gi tegningen mer plass.
  const [railCollapsed, setRailCollapsed] = useState(false);

  // Setter fargetema (lys/mørk) på dokumentet – påvirker kun :root-variablene i
  // styles.css (tegneverktøyet), ikke .site-scopet som dashboard/landing bruker.
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // Esc avslutter fokusmodus (lerretet er skjult, men fortsatt montert, så dette
  // er uavhengig av PdfCanvas sin egen Escape-håndtering for tegneverktøy).
  useEffect(() => {
    if (!focusMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') toggleFocusMode();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focusMode, toggleFocusMode]);

  // Last inn lagret mengdedata + ev. tegning når man åpner et tilbud
  useEffect(() => {
    if (!tilbud || !tilbudId) return;
    if (loadedTilbudId.current === tilbudId) return;
    loadedTilbudId.current = tilbudId;

    resetWorkspace();
    importSnapshot(tilbud.snapshot);

    // importSnapshot er synkron, så drawings er allerede satt (og migrert – se
    // migrateDrawings i store.ts – hvis dette er et eldre, enkelt-PDF-tilbud) i
    // det øyeblikket vi leser den ferske tilstanden her.
    const pdfIds = useStore.getState().drawings.map((d) => d.pdfId);
    if (pdfIds.length > 0) {
      loadAllPdfBytes(tilbudId, pdfIds)
        .then(async (byPdfId) => {
          const docs: Record<string, PdfDoc> = {};
          for (const [pdfId, bytes] of Object.entries(byPdfId)) {
            docs[pdfId] = await loadPdf(bytes);
          }
          attachPdfDocs(docs);
        })
        .catch((err) => setError(`Kunne ikke gjenopprette tegning: ${(err as Error).message}`));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tilbudId, tilbud]);

  // Lagre mengdedata til tilbudet fortløpende. Avhengighetslista dekker nå ALLE
  // feltene exportSnapshot faktisk tar med (tidligere manglet branches/bends/tags/
  // clamps/caps/measurements/symbolConfig/drawings – endringer KUN i disse ble aldri
  // lagret).
  useEffect(() => {
    if (!tilbudId || loadedTilbudId.current !== tilbudId) return;
    saveTilbudSnapshot(tilbudId, exportSnapshot());
    setLastSavedAt(new Date());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    tilbudId,
    lines,
    symbols,
    transitions,
    branches,
    bends,
    annotations,
    tags,
    clamps,
    caps,
    measurements,
    scale,
    lineConfig,
    symbolConfig,
    fileName,
    numPages,
    currentPage,
    drawings,
    disciplines,
  ]);

  if (!project || !tilbud) {
    return <Navigate to="/dashboard" replace />;
  }

  const hint = getHint(tool);

  return (
    <div className="app">
      <div className="editor-breadcrumb">
        <Link to={`/projects/${project.id}`}>{project.name}</Link>
        <ChevronRight size={13} />
        <span>{tilbud.name}</span>
        {lastSavedAt && (
          <span className="save-indicator">
            Lagret kl. {lastSavedAt.toLocaleTimeString('nb-NO', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
          </span>
        )}
      </div>
      <TopBar tilbudId={tilbud.id} tilbudName={tilbud.name} />
      {!focusMode && <ToolStrip />}
      <div className={`workspace ${focusMode ? 'focus-mode' : ''}`}>
        <Toolbar />
        <main className="stage-area">
          <PdfCanvas />
          {hint && <div className="hint-bar">{hint}</div>}
          {error && <div className="error-toast">{error}</div>}
        </main>
        <div className={`right-rail-wrap ${railCollapsed && !focusMode ? 'collapsed' : ''}`}>
          {!focusMode && (
            <button
              className="rail-toggle"
              onClick={() => setRailCollapsed((c) => !c)}
              title={railCollapsed ? 'Vis mengdelista' : 'Skjul mengdelista'}
              aria-label={railCollapsed ? 'Vis mengdelista' : 'Skjul mengdelista'}
            >
              {railCollapsed ? <ChevronLeft size={15} /> : <ChevronRight size={15} />}
            </button>
          )}
          <div className="right-rail-clip">
            <div className="right-rail">
              <QuantityPanel />
              <PropertiesPanel />
            </div>
          </div>
        </div>
      </div>
      <HelpHover />
      <ScaleDialog />
      <SettingsDialog />
      <PdfAnalysisDialog />
      <OffLineConfirmDialog />
      <PrintableReport tilbudName={tilbud.name} />
    </div>
  );
}

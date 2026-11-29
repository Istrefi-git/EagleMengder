import { create } from 'zustand';
import type {
  AnnotationEntity,
  AnnotationType,
  BendEntity,
  BranchEntity,
  BranchFittingType,
  ClampEntity,
  DuctCapEntity,
  CustomComponentDef,
  AhuSide,
  DrawingEntity,
  LineEntity,
  LineStyleId,
  MeasurementEntity,
  MeasurementType,
  PipeRenderStyle,
  RecentLineType,
  ScaleState,
  SymbolEntity,
  SymbolType,
  TagEntity,
  Theme,
  ToolMode,
  TransitionEntity,
} from './types';
import type { GroupBy, SortBy, SortDir } from './lib/quantityGroups';
import {
  CLAMP_ROD_LENGTH_MM,
  DEFAULT_CLAMP_ROD_DIAMETER,
  DEFAULT_CLAMP_SPACING,
  DEFAULT_PIPE_RENDER_STYLE,
  DEFAULT_STANDARD_LENGTHS,
  DEFAULT_THEME,
  CATEGORIES,
  SUBCATEGORIES,
  categoryOf,
  defaultBranchFittingForPipe,
  defaultSymbolProps,
  isRectDim,
  migrateSubId,
  symbolDefFor,
} from './types';
import type { PdfDoc } from './lib/pdf';
import { detectScaleFromPdf } from './lib/pdf';
import { classifyBendAngle, closestPointOnPolyline, paramAlongSegment, polylineBendAngles } from './lib/geometry';
import { dimensionDiameterMm } from './lib/dimension';
import { mmToPx } from './lib/scale';

let idCounter = 0;
const nextId = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${idCounter++}`;

/** Standard-toleranse for «er dette samme punkt» ved skjøter – ett eneste sted slik at
 * findConnectedLineIds/syncTransitionsAtJoints/endpointDegree/openEndsOf aldri kan drive
 * fra hverandre om noen justerer den. I BILDE-piksler, ikke skjermpiksler – IKKE endre
 * denne uten å forstå at planMove/syncTransitionsAtJoints/findConnectedLineIds alle
 * tolker eksisterende tegninger ut fra nåværende verdi. */
export const JOINT_EPS = 0.5;

/** Er (ax,ay) og (bx,by) «samme punkt» innenfor JOINT_EPS (eller en oppgitt toleranse)? */
export function sharesPoint(ax: number, ay: number, bx: number, by: number, eps = JOINT_EPS): boolean {
  return Math.abs(ax - bx) < eps && Math.abs(ay - by) < eps;
}

function endpointsOf(l: LineEntity): { x: number; y: number }[] {
  const n = l.points.length;
  return [
    { x: l.points[0], y: l.points[1] },
    { x: l.points[n - 2], y: l.points[n - 1] },
  ];
}

/** Finner alle linjer som er transitivt forbundet med et sett med start-id-er, via delte
 * endepunkter (samme koordinat innenfor toleranse) – brukes til å flytte en hel
 * sammenhengende rør-/kanalstrekning som én rigid enhet (se nudgeSelected), slik at
 * skjøtene ikke ryker når man flytter et enkelt segment med piltastene. Eksportert slik
 * at UI-et (dobbeltklikk-merk-strekning) kan gjenbruke akkurat samme topologi-regel. */
export function findConnectedLineIds(pageLines: LineEntity[], seedIds: string[], eps = JOINT_EPS): Set<string> {
  const visited = new Set<string>();
  const queue = [...seedIds];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const line = pageLines.find((l) => l.id === id);
    if (!line) continue;
    const pts = endpointsOf(line);
    for (const other of pageLines) {
      if (visited.has(other.id)) continue;
      const otherPts = endpointsOf(other);
      const shares = pts.some((p) => otherPts.some((op) => sharesPoint(p.x, p.y, op.x, op.y, eps)));
      if (shares) queue.push(other.id);
    }
  }
  return visited;
}

/** Antall linje-endepunkter (hver linje kan bidra 0, 1 eller 2) som ligger innenfor eps
 * av (x,y). 0 = ingenting der, 1 = åpen ende, 2 = vanlig skjøt/bend, ≥3 = avgreiningsnode.
 * Brukes til å avgjøre om en bend/overgang/avgreining er blitt foreldreløs. */
export function endpointDegree(pageLines: LineEntity[], x: number, y: number, eps = JOINT_EPS): number {
  let deg = 0;
  for (const l of pageLines) {
    for (const p of endpointsOf(l)) {
      if (sharesPoint(p.x, p.y, x, y, eps)) deg++;
    }
  }
  return deg;
}

/** For en gitt linje: er start-/sluttpunktet en ÅPEN ende (ingen annen linje deler det,
 * OG ingen avgreiningsmarkør sitter der – et påstikk-punkt er avsluttet selv om graden
 * er 1). Brukes av «pluss på åpen ende»-håndtaket. */
export function openEndsOf(
  pageLines: LineEntity[],
  lineId: string,
  branchesOnPage: BranchEntity[],
  eps = JOINT_EPS,
): [boolean, boolean] {
  const line = pageLines.find((l) => l.id === lineId);
  if (!line) return [false, false];
  const others = pageLines.filter((l) => l.id !== lineId);
  return endpointsOf(line).map(({ x, y }) => {
    const sharedByOther = others.some((l) => endpointsOf(l).some((p) => sharesPoint(p.x, p.y, x, y, eps)));
    if (sharedByOther) return false;
    const hasBranch = branchesOnPage.some((b) => sharesPoint(b.x, b.y, x, y, eps));
    return !hasBranch;
  }) as [boolean, boolean];
}

/** Sørger for at hver RENE skjøt (nøyaktig to segmenter møtes) på de endrede linjene
 * har en overgang når dimensjonene er ulike – og ingen når de er like. Idempotent: en
 * eksisterende overgang i skjøten oppdateres i stedet for at det lages en ny, så
 * gjentatte dimensjonsbytter ikke gir duplikater. Brukes av `updateLineProps`/
 * `updateManyLineProps` etter en dimensjons-/underkategoriendring – typisk rett etter
 * at «Del»-verktøyet har delt en kanal og brukeren endrer dimensjon på den ene
 * halvdelen. Samme prinsipp som `seedContinuation` (PdfCanvas.tsx) allerede bruker når
 * en fortsettelse får en annen dimensjon enn røret den fortsetter fra – her generalisert
 * til å gjelde ETTERPÅ-endringer også, ikke bare i det øyeblikket linjen tegnes.
 * Tre eller flere segmenter i samme punkt er en avgreining (har alt sin egen del) og
 * behandles bevisst ikke her. */
/** Tynn wrapper over C5-motoren (se lenger ned i filen), kalt fra updateLineProps/
 * updateManyLineProps rett etter en RENE egenskaps-endring (dimensjon/underkategori,
 * ikke geometri). `kinds: ['transition']` garanterer at motoren aldri kan så en bend
 * eller avgreining her – kun overgangen i skjøten kan opprettes/oppdateres/fjernes,
 * akkurat som denne funksjonen alltid har gjort. */
function syncTransitionsAtJoints(
  lines: LineEntity[],
  transitions: TransitionEntity[],
  currentPage: number,
  changedIds: Set<string>,
): TransitionEntity[] {
  const pts = changedPoints(lines, lines, changedIds);
  return reconcileInPatch(
    { lines, bends: [], transitions, branches: [], currentPage, scale: { metersPerPixel: null, label: '', source: 'none' } },
    pts,
    { kinds: ['transition'] },
  ).transitions;
}

/** Ligger (x,y) INNVENDIG på kroppen til `line` (ikke i et av dens egne endepunkter)?
 * Brukt til å avgjøre om en gjenværende linje fortsatt er «hovedledningen» en
 * avgreining sitter på – uten dette ville selve avstikkeren (hvis endepunkt ligger
 * nettopp der) kunne maskere seg som hovedledningen når den faktiske hovedledningen
 * er slettet. */
function isInteriorOnBody(
  line: LineEntity,
  x: number,
  y: number,
  subId: string,
  material: string,
  mpp: number | null,
): boolean {
  if (!onBodyOf(line, x, y, subId, material, mpp)) return false;
  const n = line.points.length;
  if (sharesPoint(x, y, line.points[0], line.points[1])) return false;
  if (sharesPoint(x, y, line.points[n - 2], line.points[n - 1])) return false;
  return true;
}

/** Fjerner bend/overgang/avgreining som ikke lenger har noen linje å sitte på, etter at
 * en eller flere linjer er slettet. `linesAfter` er tilstanden ETTER slettingen.
 * Kjøres kun fra deleteSelected/deleteMany – IKKE fra splitLineAt (begge halvdeler
 * beholder alle endepunkter), undo/redo (gjenoppretter hele snapshots), eller under
 * drag (kortvarige grad-1-tilstander ville ryddet bort markører som skal bestå).
 *
 * Regel, med deg = endpointDegree(pageLinesAfter, m.x, m.y):
 *  - bend/overgang: foreldreløs når deg < 2 (begge lages kun der nøyaktig to
 *    segmenter møtes – én gjenværende arm er ikke lenger en skjøt).
 *  - avgreining: fjernes når deg === 0 (ingen arm igjen), ELLER når ingen
 *    gjenværende linje har punktet innvendig på seg (hovedledningen er borte).
 * Alle tvilstilfeller faller på siden av å BEHOLDE markøren (under-sletting). */
function pruneOrphanFittings(
  linesAfter: LineEntity[],
  page: number,
  bends: BendEntity[],
  transitions: TransitionEntity[],
  branches: BranchEntity[],
  mpp: number | null,
): { bends: BendEntity[]; transitions: TransitionEntity[]; branches: BranchEntity[] } {
  const pageLines = linesAfter.filter((l) => l.page === page);

  const keepJointMarker = <T extends { page: number; x: number; y: number }>(m: T): boolean =>
    m.page !== page || endpointDegree(pageLines, m.x, m.y) >= 2;

  const keepBranch = (b: BranchEntity): boolean => {
    if (b.page !== page) return true;
    const deg = endpointDegree(pageLines, b.x, b.y);
    if (deg === 0) return false;
    // Delt endepunkt mellom ≥2 linjer er en gyldig knute uansett – dekker den vanlige
    // mid-på-kroppen-avgreiningen (arm-enden alene, deg==1, sjekkes under) OG T-rør/
    // påstikk satt på en tidligere BLENDET ende (der selve avgreiningspunktet ER et av
    // hovedlinjas egne endepunkter, som isInteriorOnBody eksplisitt ekskluderer).
    if (deg >= 2) return true;
    return pageLines.some((l) => isInteriorOnBody(l, b.x, b.y, b.subId, b.material, mpp));
  };

  return {
    bends: bends.filter(keepJointMarker),
    transitions: transitions.filter(keepJointMarker),
    branches: branches.filter(keepBranch),
  };
}

// ── C5: Delsammenstillings-motoren ──────────────────────────────────────────
//
// Rot-årsaken bak «trim virker dårlig» og «ting henger ikke sammen»: ingenting i
// appen lager en DEL etter en geometri-ENDRING (kun addLineRun ved selve tegningen,
// kun insertBranchForTarget/connectLandedEndpoints under tegning/Flytt/Kopier, kun
// syncTransitionsAtJoints ved egenskaps-endring). Trim, vertex-drag, splitLineAt og
// Align lager i dag ingenting. Motoren under er den ENE regelmotoren alle disse skal
// kalle etterpå – ren, idempotent, og typet slik at UI kan følge opp uten at motoren
// selv blokkerer på en dialog.

export type BranchLikeKind = 'bend' | 'transition' | 'branch';
const DEFAULT_RECONCILE_KINDS: BranchLikeKind[] = ['bend', 'transition', 'branch'];
/** Minste turn-vinkel (grader) som regnes som en ekte bend, ikke bare flyttall-støy fra
 * en kombinert redigering – litt romsligere enn polylineBendAngles' egen 0.5°. */
const BEND_MIN_DEG = 2;

export interface ReconcileReport {
  /** Kanal-avgreininger satt til påstikk der T-kanal STRUKTURELT også var gyldig (samme
   * rund/rektangulær form på hoved og gren) – brukeren kan bekrefte/endre med én gang,
   * se BranchChoicePopover/editId. Tomt for rør (der er standardvalget alltid entydig). */
  ambiguous: { id: string; editId: string }[];
  /** Punkter der to ULIKE underkategorier (eller materialer) møttes og derfor IKKE ble
   * koblet sammen, med mindre `allowSystemMix` var satt. */
  systemMix: { x: number; y: number }[];
}

export interface ReconcileOpts {
  /** Hvilke deltyper motoren får lov til å opprette/oppdatere/fjerne. Standard: alle
   * tre. `syncTransitionsAtJoints` kaller med kun `['transition']`, slik at en ren
   * dimensjons-/kategoriendring aldri kan så en bend eller avgreining den ikke ba om. */
  kinds?: BranchLikeKind[];
  /** Kobler sammen to punkter med ULIK subId/materiale i stedet for å la dem stå urørt
   * (se report.systemMix) – brukes av trim-verktøyet (C6) etter at brukeren har svart
   * «Ja» på systemblande-varselet. Ubrukt av C5s egne kallsteder (alle lar den stå
   * default `false`), men motoren støtter den allerede for C6. */
  allowSystemMix?: boolean;
}

type ReconcileState = Pick<AppState, 'lines' | 'bends' | 'transitions' | 'branches' | 'currentPage' | 'scale'>;

/** Unionen av GAMLE og NYE endepunkter for de oppgitte linje-id-ene – motoren tar
 * PUNKTER, ikke linje-id-er, nettopp fordi et punkt en linje FORLOT (f.eks. etter en
 * trim eller et vertex-drag) ikke lenger har noen linje-id å hentes fra i den nye
 * tilstanden, men fortsatt kan ha en bend/avgreining som er blitt foreldreløs der.
 * `before`/`after` kan være samme array (f.eks. når kun subId/dimensjon endret seg,
 * ikke selve geometrien) – da blir resultatet naturligvis bare de nåværende punktene. */
export function changedPoints(
  before: LineEntity[],
  after: LineEntity[],
  ids: Set<string>,
): { x: number; y: number }[] {
  const pts: { x: number; y: number }[] = [];
  for (const l of before) if (ids.has(l.id)) pts.push(...endpointsOf(l));
  for (const l of after) if (ids.has(l.id)) pts.push(...endpointsOf(l));
  return pts;
}

/** Ren kjerne: for hvert (klyngede) punkt, regn ut hvilken del (om noen) som BURDE sitte
 * der ut fra gjeldende geometri, og sammenlign mot det som faktisk finnes. Idempotent –
 * trygt å kjøre om igjen på et allerede riktig punkt. Rører ALDRI en deltype som ikke er
 * med i `opts.kinds`. Ytelse: naiv O(punkter × linjer) – fullt ut billig nok for de aller
 * fleste kall (≤ 8 punkter); en strekning med mange punkter (lang Flytt/Kopier) er en
 * bevisst IKKE-optimalisert vei i denne runden (se PLAN.md C5, «grid-indeks»). */
export function reconcileInPatch(
  s: ReconcileState,
  points: { x: number; y: number }[],
  opts: ReconcileOpts = {},
): { bends: BendEntity[]; transitions: TransitionEntity[]; branches: BranchEntity[]; report: ReconcileReport } {
  const kinds = new Set(opts.kinds ?? DEFAULT_RECONCILE_KINDS);
  const allowSystemMix = opts.allowSystemMix ?? false;
  const page = s.currentPage;
  const mpp = s.scale.metersPerPixel;
  const pageLines = s.lines.filter((l) => l.page === page);

  // Klynger inn-punktene innenfor JOINT_EPS – flere kallere (changedPoints særlig) kan
  // gi nesten-duplikater for samme fysiske knute.
  const clusterKey = (x: number, y: number) => `${Math.round(x / JOINT_EPS)}:${Math.round(y / JOINT_EPS)}`;
  const seenKeys = new Set<string>();
  const uniquePoints: { x: number; y: number }[] = [];
  for (const p of points) {
    const k = clusterKey(p.x, p.y);
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);
    uniquePoints.push(p);
  }

  let bends = s.bends;
  let transitions = s.transitions;
  let branches = s.branches;
  const report: ReconcileReport = { ambiguous: [], systemMix: [] };

  type Desired =
    | { kind: 'none' }
    | { kind: 'bend'; subId: string; material: string; dimension: string; angleDeg: number }
    | { kind: 'transition'; subId: string; material: string; fromDimension: string; toDimension: string }
    | {
        kind: 'branch';
        subId: string;
        material: string;
        dimension: string;
        branchDimension: string;
        angleDeg: number;
        ambiguous: boolean;
      };

  for (const P of uniquePoints) {
    // Alle linje-endepunkter som møtes nøyaktig her, med hver sin FJERNE ende (den andre
    // enden av samme linje) – graden er ganske enkelt lengden på denne lista.
    const at: { line: LineEntity; far: { x: number; y: number } }[] = [];
    for (const l of pageLines) {
      const eps = endpointsOf(l);
      eps.forEach((pt, i) => {
        if (sharesPoint(pt.x, pt.y, P.x, P.y)) at.push({ line: l, far: eps[1 - i] });
      });
    }
    const deg = at.length;

    let desired: Desired = { kind: 'none' };

    if (deg === 2) {
      const [a, b] = at;
      const sameSystem = a.line.subId === b.line.subId && a.line.material === b.line.material;
      if (!sameSystem && !allowSystemMix) {
        report.systemMix.push(P);
      } else {
        const subId = a.line.subId;
        const material = a.line.material;
        if (a.line.dimension !== b.line.dimension) {
          desired = { kind: 'transition', subId, material, fromDimension: b.line.dimension, toDimension: a.line.dimension };
        } else {
          const turn = turnAngleDeg(a.far, P, b.far);
          if (turn > BEND_MIN_DEG) {
            desired = { kind: 'bend', subId, material, dimension: a.line.dimension, angleDeg: classifyBendAngle(turn) };
          }
        }
      }
    } else if (deg >= 3) {
      // Hovedparet = de to armene hvis retninger er nærmest kollineære (en «gjennomgang»
      // gjennom knuten); resten er avgreining(er). Faller tilbake til de to første hvis
      // ingen par peker tydelig rett gjennom (en ekte Y-knute har ikke noe «riktig» svar).
      let bestPair: [number, number] = [0, 1];
      let bestTurn = Infinity;
      for (let i = 0; i < at.length; i++) {
        for (let j = i + 1; j < at.length; j++) {
          const turn = turnAngleDeg(at[i].far, P, at[j].far);
          if (turn < bestTurn) {
            bestTurn = turn;
            bestPair = [i, j];
          }
        }
      }
      const [mi, mj] = bestPair;
      const main = at[mi];
      const branchArm = at.find((_, i) => i !== mi && i !== mj);
      if (branchArm) {
        const sameSystem = main.line.subId === branchArm.line.subId && main.line.material === branchArm.line.material;
        if (!sameSystem && !allowSystemMix) {
          report.systemMix.push(P);
        } else {
          const kind = categoryOf(main.line.subId)?.kind;
          const mainDim = main.line.dimension;
          const branchDim = branchArm.line.dimension;
          const angleDeg = (Math.atan2(P.y - main.far.y, P.x - main.far.x) * 180) / Math.PI;
          desired = {
            kind: 'branch',
            subId: main.line.subId,
            material: main.line.material,
            dimension: mainDim,
            branchDimension: branchDim,
            angleDeg,
            ambiguous: kind === 'duct' && isRectDim(mainDim) === isRectDim(branchDim),
          };
        }
      }
    } else if (deg === 1) {
      // Åpen ende – lander den MIDT PÅ kroppen til en annen linje (ikke i et av dens
      // egne endepunkter, det er en vanlig skjøt/bend), er det et påstikk/avgreining.
      // Samme regel som connectLandedEndpoints (PdfCanvas) brukte alene for Flytt/Kopier
      // – generalisert her til å gjelde alle redigeringer.
      const own = at[0];
      let best: { line: LineEntity; cp: NonNullable<ReturnType<typeof closestPointOnPolyline>> } | null = null;
      for (const other of pageLines) {
        if (other.id === own.line.id) continue;
        const n = other.points.length;
        if (sharesPoint(P.x, P.y, other.points[0], other.points[1])) continue;
        if (sharesPoint(P.x, P.y, other.points[n - 2], other.points[n - 1])) continue;
        if (!onBodyOf(other, P.x, P.y, other.subId, other.material, mpp)) continue;
        const cp = closestPointOnPolyline(other.points, P);
        if (cp && (!best || cp.distance < best.cp.distance)) best = { line: other, cp };
      }
      if (best) {
        const sameSystem = best.line.subId === own.line.subId && best.line.material === own.line.material;
        if (!sameSystem && !allowSystemMix) {
          report.systemMix.push(P);
        } else {
          const kind = categoryOf(best.line.subId)?.kind;
          desired = {
            kind: 'branch',
            subId: best.line.subId,
            material: best.line.material,
            dimension: best.line.dimension,
            branchDimension: own.line.dimension,
            angleDeg: best.cp.angleDeg,
            ambiguous: kind === 'duct' && isRectDim(best.line.dimension) === isRectDim(own.line.dimension),
          };
        }
      }
    }

    const existingBend = bends.find((b) => b.page === page && sharesPoint(b.x, b.y, P.x, P.y));
    const existingTransition = transitions.find((t) => t.page === page && sharesPoint(t.x, t.y, P.x, P.y));
    const existingBranch = branches.find((b) => b.page === page && sharesPoint(b.x, b.y, P.x, P.y));

    if (kinds.has('bend')) {
      if (desired.kind === 'bend') {
        const d = desired;
        bends = existingBend
          ? bends.map((b) =>
              b.id === existingBend.id
                ? { ...b, subId: d.subId, material: d.material, dimension: d.dimension, angleDeg: d.angleDeg, x: P.x, y: P.y }
                : b,
            )
          : [
              ...bends,
              { id: nextId('bend'), page, subId: d.subId, material: d.material, dimension: d.dimension, x: P.x, y: P.y, angleDeg: d.angleDeg },
            ];
      } else if (existingBend) {
        bends = bends.filter((b) => b.id !== existingBend.id);
      }
    }
    if (kinds.has('transition')) {
      if (desired.kind === 'transition') {
        const d = desired;
        transitions = existingTransition
          ? transitions.map((t) =>
              t.id === existingTransition.id
                ? { ...t, subId: d.subId, material: d.material, fromDimension: d.fromDimension, toDimension: d.toDimension, x: P.x, y: P.y }
                : t,
            )
          : [
              ...transitions,
              { id: nextId('trans'), page, subId: d.subId, material: d.material, fromDimension: d.fromDimension, toDimension: d.toDimension, x: P.x, y: P.y },
            ];
      } else if (existingTransition) {
        transitions = transitions.filter((t) => t.id !== existingTransition.id);
      }
    }
    if (kinds.has('branch')) {
      if (desired.kind === 'branch') {
        const d = desired;
        if (existingBranch) {
          // Bevisst valg: BEHOLDER eksisterende fittingType (påstikk/T-kanal) – en
          // brukers manuelle valg skal ikke reverseres av en senere, urelatert
          // redigering i samme knute (f.eks. et lite vertex-nudge).
          branches = branches.map((b) =>
            b.id === existingBranch.id
              ? { ...b, subId: d.subId, material: d.material, dimension: d.dimension, branchDimension: d.branchDimension, angleDeg: d.angleDeg, x: P.x, y: P.y }
              : b,
          );
        } else {
          const fittingType: BranchFittingType =
            categoryOf(d.subId)?.kind === 'duct' ? 'saddle_tap' : defaultBranchFittingForPipe(d.subId);
          const id = nextId('branch');
          branches = [
            ...branches,
            { id, page, subId: d.subId, material: d.material, dimension: d.dimension, branchDimension: d.branchDimension, fittingType, x: P.x, y: P.y, angleDeg: d.angleDeg },
          ];
          if (d.ambiguous) report.ambiguous.push({ id, editId: id });
        }
      } else if (existingBranch) {
        branches = branches.filter((b) => b.id !== existingBranch.id);
      }
    }
  }

  return { bends, transitions, branches, report };
}

/** Hva et flytte-/kopier-steg (Flytt/Kopier-verktøyet, eller piltastene) skal virke på.
 * `planMove` regner ut id-settene ÉN gang ved gest-start (den kostbare
 * sammenhengs-analysen kjøres ikke på nytt for hver musebevegelse); `applyMovePlan`
 * er en ren funksjon som brukes av BÅDE spøkelses-forhåndsvisningen og selve
 * commit-en, slik at de aldri kan vise/gjøre forskjellige ting. */
export interface MovePlan {
  /** 'single' = nøyaktig én linje valgt → linjen selv flyttes rigid, og naboer som deler
   * et endepunkt med den «skjøtes» (deres delte vertex følger med, motsatt ende står
   * fast) – se applySingleLineMove. 'rigid' = alt annet → hele den sammenhengende
   * strekningen + resten av utvalget translateres rigid (nudgeSelected-semantikk). */
  mode: 'single' | 'rigid';
  /** Kun for 'single'. */
  lineId?: string;
  /** Linjer som flyttes (for 'single': kun lineId selv). */
  lineIds: Set<string>;
  bendIds: Set<string>;
  transitionIds: Set<string>;
  branchIds: Set<string>;
  tagIds: Set<string>;
  symbolIds: Set<string>;
  clampIds: Set<string>;
  annotationIds: Set<string>;
  measurementIds: Set<string>;
}

/** Delmengden av AppState som planMove/applyMovePlan faktisk trenger. Holdt smalt
 * (i stedet for hele AppState) slik at PdfCanvas' spøkelses-forhåndsvisning kan bygge
 * et lett øyeblikksbilde fra sine egne `useStore`-selektorer, uten å måtte late som om
 * den har alle de 130+ feltene på det fulle AppState. */
export type MoveSourceState = Pick<
  AppState,
  | 'lines'
  | 'symbols'
  | 'transitions'
  | 'branches'
  | 'bends'
  | 'annotations'
  | 'tags'
  | 'clamps'
  | 'measurements'
  | 'currentPage'
  | 'scale'
  | 'multiSelection'
  | 'selectedId'
  | 'selectedKind'
>;

/** Bestemmer HVA som skal flyttes/kopieres for gjeldende utvalg. Speiler den gamle
 * nudgeSelected-seedingen, men tetter tre hull: (1) markører midt på kroppen til en
 * flyttet linje følger med (samme onBody-idiom som moveSingleLine bruker til vanlig
 * piltast-flytting av én linje), (2) frittstående valgte symboler/tagger/klammer/
 * annotasjoner/målinger flyttes også – ikke bare de som henger på en flyttet linje, og
 * (3) et utvalg helt uten linjer gir fortsatt en gyldig plan. */
export function planMove(s: MoveSourceState, opts: { forceRigid?: boolean } = {}): MovePlan | null {
  const ids = new Set(s.multiSelection);
  if (s.selectedId) ids.add(s.selectedId);
  if (ids.size === 0) return null;

  const pageLines = s.lines.filter((l) => l.page === s.currentPage);
  const seedLineIds = Array.from(ids).filter((id) => pageLines.some((l) => l.id === id));

  // Rigid-flytt-med-nabo-skjøting kun når AKKURAT ÉN entitet totalt er valgt, og den
  // er en linje – uansett HVORDAN den ble valgt (klikk, gummibånd rundt nøyaktig én,
  // eller shift-klikk til nøyaktig én). Tidligere sjekket dette kun `selectedId` (ikke
  // `multiSelection`), så en gummibånds- eller shift-klikk-seleksjon av nøyaktig én
  // kanal trigget feilaktig «rigid»-modus (hele den sammenhengende strekningen flyttet
  // seg via findConnectedLineIds). `forceRigid` lar nudgeSelected (piltaster) eksplisitt
  // be om den gamle hele-strekningen-oppførselen uansett – uendret.
  if (!opts.forceRigid && ids.size === 1 && seedLineIds.length === 1) {
    return {
      mode: 'single',
      lineId: seedLineIds[0],
      lineIds: new Set(seedLineIds),
      bendIds: new Set(),
      transitionIds: new Set(),
      branchIds: new Set(),
      tagIds: new Set(),
      symbolIds: new Set(),
      clampIds: new Set(),
      annotationIds: new Set(),
      measurementIds: new Set(),
    };
  }

  const lineIds = findConnectedLineIds(pageLines, seedLineIds);
  const movingLines = pageLines.filter((l) => lineIds.has(l.id));

  // Alle punkter (før flytting) på linjene som flyttes – brukes til å finne hvilke
  // bend-/overgang-/avgreiningsmarkører som satt akkurat på disse skjøtene.
  const oldPoints: { x: number; y: number }[] = [];
  for (const l of movingLines) {
    for (let i = 0; i + 1 < l.points.length; i += 2) oldPoints.push({ x: l.points[i], y: l.points[i + 1] });
  }
  const nearOld = (x: number, y: number, eps = 0.5) =>
    oldPoints.some((p) => Math.abs(p.x - x) < eps && Math.abs(p.y - y) < eps);

  // Mid-kropp-markører (påstikk/overganger) på en av de flyttede linjene – samme
  // halvbredde-idiom som moveSingleLine sin onBody, sjekket mot ALLE flyttede linjer.
  const onBodyOfMoving = (x: number, y: number, subId: string, material: string): boolean =>
    movingLines.some((l) => onBodyOf(l, x, y, subId, material, s.scale.metersPerPixel));

  const onPage = <T extends { page: number }>(arr: T[]) => arr.filter((e) => e.page === s.currentPage);

  const bendIds = new Set(
    onPage(s.bends)
      .filter((b) => ids.has(b.id) || nearOld(b.x, b.y))
      .map((b) => b.id),
  );
  const transitionIds = new Set(
    onPage(s.transitions)
      .filter((t) => ids.has(t.id) || nearOld(t.x, t.y) || onBodyOfMoving(t.x, t.y, t.subId, t.material))
      .map((t) => t.id),
  );
  const branchIds = new Set(
    onPage(s.branches)
      .filter((b) => ids.has(b.id) || nearOld(b.x, b.y) || onBodyOfMoving(b.x, b.y, b.subId, b.material))
      .map((b) => b.id),
  );
  const tagIds = new Set(
    onPage(s.tags)
      .filter((t) => ids.has(t.id) || lineIds.has(t.lineId))
      .map((t) => t.id),
  );
  const symbolIds = new Set(
    onPage(s.symbols)
      .filter((sy) => ids.has(sy.id) || (sy.mountedLineId != null && lineIds.has(sy.mountedLineId)))
      .map((sy) => sy.id),
  );
  const clampIds = new Set(
    onPage(s.clamps)
      .filter((c) => ids.has(c.id) || lineIds.has(c.lineId))
      .map((c) => c.id),
  );
  const annotationIds = new Set(
    onPage(s.annotations)
      .filter((a) => ids.has(a.id))
      .map((a) => a.id),
  );
  const measurementIds = new Set(
    onPage(s.measurements)
      .filter((m) => ids.has(m.id))
      .map((m) => m.id),
  );

  if (
    lineIds.size === 0 &&
    bendIds.size === 0 &&
    transitionIds.size === 0 &&
    branchIds.size === 0 &&
    tagIds.size === 0 &&
    symbolIds.size === 0 &&
    clampIds.size === 0 &&
    annotationIds.size === 0 &&
    measurementIds.size === 0
  ) {
    return null;
  }

  return {
    mode: 'rigid',
    lineIds,
    bendIds,
    transitionIds,
    branchIds,
    tagIds,
    symbolIds,
    clampIds,
    annotationIds,
    measurementIds,
  };
}

type MoveDrawPatch = Pick<
  AppState,
  'lines' | 'symbols' | 'transitions' | 'branches' | 'bends' | 'tags' | 'clamps' | 'annotations' | 'measurements'
>;

/** Ren funksjon: regner ut hvordan tegnedataene ser ut etter at `plan` er forskjøvet
 * med (dx,dy) – uten å mutere state. Brukes for både spøkelses-forhåndsvisningen
 * (matet med det rå utvalget) og selve commit-en (via moveSelection). */
export function applyMovePlan(s: MoveSourceState, plan: MovePlan, dx: number, dy: number): MoveDrawPatch {
  if (plan.mode === 'single' && plan.lineId) {
    return applySingleLineMove(s, plan.lineId, dx, dy);
  }

  const { lineIds, bendIds, transitionIds, branchIds, tagIds, symbolIds, clampIds, annotationIds, measurementIds } =
    plan;
  const shift = (pts: number[]) => pts.map((v, i) => (i % 2 === 0 ? v + dx : v + dy));

  return {
    lines: s.lines.map((l) => {
      if (lineIds.has(l.id)) return { ...l, points: shift(l.points) };
      // En kanal som ikke selv flyttes, men er ankret i et utstyr som flyttes: kun den
      // ankrede enden følger med (kanalen strekkes), se applySymbolMove.
      if (l.anchorSymbolId && symbolIds.has(l.anchorSymbolId)) {
        const pts = l.points.slice();
        const i = l.anchorEnd === 'end' ? pts.length - 2 : 0;
        pts[i] += dx;
        pts[i + 1] += dy;
        return { ...l, points: pts };
      }
      return l;
    }),
    bends: s.bends.map((b) => (bendIds.has(b.id) ? { ...b, x: b.x + dx, y: b.y + dy } : b)),
    transitions: s.transitions.map((t) => (transitionIds.has(t.id) ? { ...t, x: t.x + dx, y: t.y + dy } : t)),
    branches: s.branches.map((b) => (branchIds.has(b.id) ? { ...b, x: b.x + dx, y: b.y + dy } : b)),
    tags: s.tags.map((t) =>
      tagIds.has(t.id) ? { ...t, x: t.x + dx, y: t.y + dy, labelX: t.labelX + dx, labelY: t.labelY + dy } : t,
    ),
    symbols: s.symbols.map((sy) => (symbolIds.has(sy.id) ? { ...sy, x: sy.x + dx, y: sy.y + dy } : sy)),
    clamps: s.clamps.map((c) => (clampIds.has(c.id) ? { ...c, x: c.x + dx, y: c.y + dy } : c)),
    annotations: s.annotations.map((a) => {
      if (!annotationIds.has(a.id)) return a;
      return {
        ...a,
        x: a.x + dx,
        y: a.y + dy,
        anchorX: a.anchorX != null ? a.anchorX + dx : undefined,
        anchorY: a.anchorY != null ? a.anchorY + dy : undefined,
        points: a.points ? shift(a.points) : undefined,
      };
    }),
    measurements: s.measurements.map((m) => (measurementIds.has(m.id) ? { ...m, points: shift(m.points) } : m)),
  };
}

/** Alle naboer (på siden, ikke `excludeLineId` selv) som deler endepunktet (x,y) –
 * ett-hopps søk, ikke rekursivt. Trukket ut av `applySingleLineMove` uendret, slik at
 * `moveLineVertex` (endepunkt-drag) kan gjenbruke nøyaktig samme nabo-regel som
 * kropp-draget allerede bruker, i stedet for å duplisere den. */
function neighborsAtPoint(
  pageLines: LineEntity[],
  excludeLineId: string,
  x: number,
  y: number,
  eps = JOINT_EPS,
): { line: LineEntity; vertexIndex: number }[] {
  const neighbors: { line: LineEntity; vertexIndex: number }[] = [];
  for (const other of pageLines) {
    if (other.id === excludeLineId) continue;
    const on = other.points.length;
    for (const i of [0, on - 2]) {
      if (sharesPoint(other.points[i], other.points[i + 1], x, y, eps)) {
        neighbors.push({ line: other, vertexIndex: i });
      }
    }
  }
  return neighbors;
}

/** Turn-vinkel i grader mellom (prev→cur) og (cur→next), samme formel som
 * polylineBendAngles (geometry.ts) – brukt til å regne om en bend-markørs angleDeg når
 * naboen på den ene siden har endret retning etter flytting/drag. */
function turnAngleDeg(
  prev: { x: number; y: number },
  cur: { x: number; y: number },
  next: { x: number; y: number },
): number {
  const a1 = Math.atan2(cur.y - prev.y, cur.x - prev.x);
  const a2 = Math.atan2(next.y - cur.y, next.x - cur.x);
  let turn = ((a2 - a1) * 180) / Math.PI;
  turn = ((((turn + 180) % 360) + 360) % 360) - 180;
  return Math.abs(turn);
}

/** Ligger punktet (x,y) på KROPPEN (ikke bare i et endepunkt) til `line`, innenfor en
 * halv rørbredde + margin – og krever samme subId/material, så en markør på en
 * parallell nabo-kanal ikke plukkes opp ved en feil. `mpp` = scale.metersPerPixel. */
function onBodyOf(
  line: LineEntity,
  x: number,
  y: number,
  subId: string,
  material: string,
  mpp: number | null,
): boolean {
  if (subId !== line.subId || material !== line.material) return false;
  const halfW = Math.max(mmToPx(dimensionDiameterMm(line.dimension), mpp) / 2, 4);
  const cp = closestPointOnPolyline(line.points, { x, y });
  return cp != null && cp.distance <= halfW;
}

/** Rigid flytting av én enkelt linje, med «skjøting» av naboer: L selv oversettes
 * alltid nøyaktig med (dx,dy) – akkurat dit brukeren drar den – mens hver nabo som
 * deler et endepunkt med L kun får SITT delte hjørnepunkt flyttet til L sitt nye
 * endepunkt. Naboens motsatte ende rører vi ikke, så naboen endrer retning/lengde
 * («skjøtes») for å nå den flyttede kanalen – i stedet for at L selv formes om via
 * en skjæringsberegning (den gamle, vinkelbevarende algoritmen). Samme regel for
 * T-forgreininger (≥2 naboer på ett endepunkt) som for én nabo – ingen
 * spesialtilfelle lenger, siden L uansett bare translateres. */
function applySingleLineMove(s: MoveSourceState, lineId: string, dx: number, dy: number): MoveDrawPatch {
  const line = s.lines.find((l) => l.id === lineId && l.page === s.currentPage);
  if (!line) {
    return {
      lines: s.lines,
      symbols: s.symbols,
      transitions: s.transitions,
      branches: s.branches,
      bends: s.bends,
      tags: s.tags,
      clamps: s.clamps,
      annotations: s.annotations,
      measurements: s.measurements,
    };
  }

  const pageLines = s.lines.filter((l) => l.page === line.page);
  const near = sharesPoint;

  const n = line.points.length;
  const oldEndpoints = [
    { x: line.points[0], y: line.points[1] },
    { x: line.points[n - 2], y: line.points[n - 1] },
  ];
  // L flyttes alltid rigid – det nye endepunktet er ALLTID E+(dx,dy), uansett naboer.
  const newEndpoint = oldEndpoints.map((p) => ({ x: p.x + dx, y: p.y + dy }));
  // L sitt eget punkt nærmest hvert endepunkt (adjacent, ikke nødvendigvis motsatt
  // endepunkt hvis L selv har indre punkter) – brukt til å regne om bend-vinkelen
  // ved skjøtet, se turnAngleDeg under.
  const adjacentOnL = [
    n > 4 ? { x: line.points[2], y: line.points[3] } : oldEndpoints[1],
    n > 4 ? { x: line.points[n - 4], y: line.points[n - 3] } : oldEndpoints[0],
  ];

  const neighborMoves: { lineId: string; vertexIndex: number; x: number; y: number }[] = [];
  // Naboens faste fjern-ende per endepunkt-indeks k – kun satt når nøyaktig én nabo
  // deler det endepunktet (en ekte «bend»/fortsettelse, ikke en forgreining) – brukt
  // til å regne om bend-markørens angleDeg, siden naboen nå kan stå i en annen vinkel
  // enn før flyttingen.
  const singleNeighborFar: ({ x: number; y: number } | null)[] = [null, null];

  oldEndpoints.forEach((E, k) => {
    const neighbors = neighborsAtPoint(pageLines, lineId, E.x, E.y);
    // Alle naboer (uansett antall) følger det delte skjøtpunktet til L sin NYE
    // posisjon; deres motsatte ende står fast, så naboen «skjøtes» i stedet for at L
    // selv formes om.
    for (const nb of neighbors) {
      neighborMoves.push({ lineId: nb.line.id, vertexIndex: nb.vertexIndex, x: newEndpoint[k].x, y: newEndpoint[k].y });
    }
    if (neighbors.length === 1) {
      const nb = neighbors[0];
      const nn = nb.line.points.length;
      const sharedIsStart = nb.vertexIndex === 0;
      singleNeighborFar[k] = sharedIsStart
        ? { x: nb.line.points[nn - 2], y: nb.line.points[nn - 1] }
        : { x: nb.line.points[0], y: nb.line.points[1] };
    }
  });

  const movesByLine = new Map<string, { vertexIndex: number; x: number; y: number }[]>();
  for (const m of neighborMoves) {
    const arr = movesByLine.get(m.lineId) ?? [];
    arr.push({ vertexIndex: m.vertexIndex, x: m.x, y: m.y });
    movesByLine.set(m.lineId, arr);
  }

  // Hvor havner et gammelt skjøtpunkt? Brukt for å flytte markører til det NYE
  // skjøtpunktet (ikke bare med (dx,dy)), slik at de blir liggende riktig.
  const remap = (x: number, y: number): { k: number; point: { x: number; y: number } } | null => {
    for (let k = 0; k < oldEndpoints.length; k++) {
      if (near(oldEndpoints[k].x, oldEndpoints[k].y, x, y)) return { k, point: newEndpoint[k] };
    }
    return null;
  };

  // Påstikk/overganger sitter ofte MIDT PÅ kroppen til den flyttede linjen (ikke i et
  // endepunkt), så `remap` alene fanger dem ikke – de ville blitt liggende igjen mens
  // kanalen gled ut under dem. `onBodyOf` (modulnivå) tester mot linjens GAMLE
  // geometri (før flytting), innenfor en halv rørbredde + margin, med samme
  // subId/material-krav som før.
  const onBody = (x: number, y: number, subId: string, material: string): boolean =>
    onBodyOf(line, x, y, subId, material, s.scale.metersPerPixel);

  return {
    lines: s.lines.map((l) => {
      if (l.id === lineId) {
        // L oversettes rigid – hvert punkt (endepunkter OG indre punkter) shiftes likt.
        return { ...l, points: l.points.map((v, i) => (i % 2 === 0 ? v + dx : v + dy)) };
      }
      const moves = movesByLine.get(l.id);
      if (!moves) return l;
      const pts = [...l.points];
      for (const mv of moves) {
        pts[mv.vertexIndex] = mv.x;
        pts[mv.vertexIndex + 1] = mv.y;
      }
      return { ...l, points: pts };
    }),
    // Skjøt-markører flyttes til det nye skjøtpunktet. Der nøyaktig én nabo delte
    // punktet (en ekte bend/fortsettelse), regnes angleDeg om siden naboen kan ha
    // endret retning; ved forgreininger (0 eller ≥2 naboer) beholdes angleDeg som før.
    bends: s.bends.map((b) => {
      const r = remap(b.x, b.y);
      if (!r) return b;
      const far = singleNeighborFar[r.k];
      const angleDeg = far ? classifyBendAngle(turnAngleDeg(adjacentOnL[r.k], r.point, far)) : b.angleDeg;
      return { ...b, x: r.point.x, y: r.point.y, angleDeg };
    }),
    transitions: s.transitions.map((t) => {
      const r = remap(t.x, t.y);
      if (r) return { ...t, x: r.point.x, y: r.point.y };
      return onBody(t.x, t.y, t.subId, t.material) ? { ...t, x: t.x + dx, y: t.y + dy } : t;
    }),
    branches: s.branches.map((b) => {
      const r = remap(b.x, b.y);
      if (r) return { ...b, x: r.point.x, y: r.point.y };
      return onBody(b.x, b.y, b.subId, b.material) ? { ...b, x: b.x + dx, y: b.y + dy } : b;
    }),
    // Tagger og montert utstyr på den flyttede linjen følger med.
    tags: s.tags.map((t) =>
      t.lineId === lineId ? { ...t, x: t.x + dx, y: t.y + dy, labelX: t.labelX + dx, labelY: t.labelY + dy } : t,
    ),
    symbols: s.symbols.map((sy) => (sy.mountedLineId === lineId ? { ...sy, x: sy.x + dx, y: sy.y + dy } : sy)),
    clamps: s.clamps.map((c) => (c.lineId === lineId ? { ...c, x: c.x + dx, y: c.y + dy } : c)),
    annotations: s.annotations,
    measurements: s.measurements,
  };
}

/** Flytter ETT endepunkt av `line` til (x,y), og strekker enhver nabo som delte det
 * GAMLE punktet med til det nye – samme skjøte-regel som applySingleLineMove bruker
 * for kropp-drag, bare begrenset til ett endepunkt i stedet for begge. Ved nøyaktig
 * én nabo (en ekte bend/fortsettelse, ikke en forgreiningsnode) regnes bend-markørens
 * angleDeg om med samme turnAngleDeg-formel.
 *
 * Bevisst UTENFOR scope her (C5b, ikke gjort): markører som ligger MIDT PÅ selve den
 * dragede linjas egen kropp (tag/klammer/montert utstyr) – et endepunkt-drag endrer
 * både lengde og retning på linja, så en flat (dx,dy)-forskyvning (slik kropp-drag
 * bruker) ville plassert dem feil. De blir stående som i dag inntil C5b legger til
 * parameter-t-bevart reprojisering. */
function applyVertexMove(
  s: MoveSourceState,
  lineId: string,
  vertexIndex: number,
  x: number,
  y: number,
  opts: { detach?: boolean } = {},
): MoveDrawPatch {
  const unchanged: MoveDrawPatch = {
    lines: s.lines,
    symbols: s.symbols,
    transitions: s.transitions,
    branches: s.branches,
    bends: s.bends,
    tags: s.tags,
    clamps: s.clamps,
    annotations: s.annotations,
    measurements: s.measurements,
  };
  const line = s.lines.find((l) => l.id === lineId && l.page === s.currentPage);
  if (!line) return unchanged;

  const oldX = line.points[vertexIndex];
  const oldY = line.points[vertexIndex + 1];

  const movedLines = s.lines.map((l) => {
    if (l.id !== lineId) return l;
    const pts = l.points.slice();
    pts[vertexIndex] = x;
    pts[vertexIndex + 1] = y;
    return { ...l, points: pts };
  });

  if (opts.detach) return { ...unchanged, lines: movedLines };

  const pageLines = s.lines.filter((l) => l.page === line.page);
  const neighbors = neighborsAtPoint(pageLines, lineId, oldX, oldY);

  const lines = movedLines.map((l) => {
    const nb = neighbors.find((n) => n.line.id === l.id);
    if (!nb) return l;
    const pts = l.points.slice();
    pts[nb.vertexIndex] = x;
    pts[nb.vertexIndex + 1] = y;
    return { ...l, points: pts };
  });

  // Naboens faste fjern-ende – kun satt ved nøyaktig én nabo (ekte bend), samme idiom
  // som applySingleLineMove sin singleNeighborFar.
  let singleNeighborFar: { x: number; y: number } | null = null;
  if (neighbors.length === 1) {
    const nb = neighbors[0];
    const nn = nb.line.points.length;
    singleNeighborFar =
      nb.vertexIndex === 0
        ? { x: nb.line.points[nn - 2], y: nb.line.points[nn - 1] }
        : { x: nb.line.points[0], y: nb.line.points[1] };
  }
  // L sitt eget andre punkt (det som IKKE dras) – "cur"-siden av skjøtet i
  // turnAngleDeg, samme rolle som adjacentOnL i applySingleLineMove.
  const otherIndex = vertexIndex === 0 ? line.points.length - 2 : 0;
  const adjacentOnL = { x: line.points[otherIndex], y: line.points[otherIndex + 1] };

  const remap = (px: number, py: number): { x: number; y: number } | null =>
    sharesPoint(px, py, oldX, oldY) ? { x, y } : null;

  return {
    lines,
    bends: s.bends.map((b) => {
      const r = remap(b.x, b.y);
      if (!r) return b;
      const angleDeg = singleNeighborFar
        ? classifyBendAngle(turnAngleDeg(adjacentOnL, r, singleNeighborFar))
        : b.angleDeg;
      return { ...b, x: r.x, y: r.y, angleDeg };
    }),
    transitions: s.transitions.map((t) => {
      const r = remap(t.x, t.y);
      return r ? { ...t, x: r.x, y: r.y } : t;
    }),
    branches: s.branches.map((b) => {
      const r = remap(b.x, b.y);
      return r ? { ...b, x: r.x, y: r.y } : b;
    }),
    symbols: s.symbols,
    tags: s.tags,
    clamps: s.clamps,
    annotations: s.annotations,
    measurements: s.measurements,
  };
}

/** Verdensposisjon for en aggregat-port (eller midtpunktet på en kortside, med
 * `fx = 0`), gitt brøk av bredde/lengde i aggregatets lokale koordinater (se AHU_PORTS
 * i types.ts). Samme mål som symbolRenderScale (PdfCanvas) bruker for glyfen:
 * lokal x = bredde, lokal y = lengde, rotert med `sym.rotation`. Uten målestokk brukes
 * glyfens nominelle 22-enheters boks. Returnerer også utretningen (enhetsvektor ut av
 * kortsiden). */
export function ahuPointWorld(
  sym: SymbolEntity,
  fx: number,
  fy: number,
  mpp: number | null,
): { x: number; y: number; outX: number; outY: number } {
  const widthMm = Number(sym.props.width) || 1200;
  const lengthMm = Number(sym.props.length) || 2000;
  const w = mpp ? mmToPx(widthMm, mpp) : 22;
  const l = mpp ? mmToPx(lengthMm, mpp) : 22;
  const lx = fx * w;
  const ly = fy * l;
  const rad = (sym.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const sign = fy < 0 ? -1 : 1;
  return {
    x: sym.x + lx * cos - ly * sin,
    y: sym.y + lx * sin + ly * cos,
    outX: -sign * sin,
    outY: sign * cos,
  };
}

/** Piltast-/flytt-semantikk for ETT valgt utstyr:
 *  - Montert på en linje (`mountedLineId`): ny posisjon projiseres tilbake på vertslinja,
 *    så et spjeld glir langs kanalen i stedet for å forlate den.
 *  - Ellers: utstyret flyttes fritt, og hver linje-ende som er ankret i det
 *    (`anchorSymbolId`, f.eks. kanaler tegnet fra aggregatets pluss) flyttes med – kun
 *    den ankrede enden, så kanalen strekkes og den andre enden står fast. */
function applySymbolMove(s: MoveSourceState, symId: string, dx: number, dy: number): MoveDrawPatch | null {
  const sym = s.symbols.find((sy) => sy.id === symId && sy.page === s.currentPage);
  if (!sym) return null;
  const base: MoveDrawPatch = {
    lines: s.lines,
    symbols: s.symbols,
    transitions: s.transitions,
    branches: s.branches,
    bends: s.bends,
    tags: s.tags,
    clamps: s.clamps,
    annotations: s.annotations,
    measurements: s.measurements,
  };
  const host = sym.mountedLineId ? s.lines.find((l) => l.id === sym.mountedLineId) : undefined;
  if (host) {
    const cp = closestPointOnPolyline(host.points, { x: sym.x + dx, y: sym.y + dy });
    if (!cp) return null;
    return { ...base, symbols: s.symbols.map((sy) => (sy.id === symId ? { ...sy, x: cp.x, y: cp.y } : sy)) };
  }
  // Revit-aktig: det ankrede segmentet S holder RETNINGEN sin. Flyttingen deles i en
  // komponent langs S (bare portenden flytter seg → S blir lengre/kortere) og en
  // komponent på tvers (hele S forskyves parallelt). Den andre enden av S – og
  // naboenes delte knekkpunkt der – flyttes kun med tverr-komponenten, slik at et
  // vinkelrett nabosegment bare forlenges/forkortes og bend-vinkelen bevares.
  const pageLines = s.lines.filter((l) => l.page === sym.page);
  const farMoves = new Map<string, { vertexIndex: number; x: number; y: number }[]>();
  const anchoredMoves = new Map<string, number[]>();
  for (const l of pageLines) {
    if (l.anchorSymbolId !== symId) continue;
    const n = l.points.length;
    const ai = l.anchorEnd === 'end' ? n - 2 : 0;
    const fi = l.anchorEnd === 'end' ? 0 : n - 2;
    const ax = l.points[ai];
    const ay = l.points[ai + 1];
    const fx = l.points[fi];
    const fy = l.points[fi + 1];
    const len = Math.hypot(fx - ax, fy - ay) || 1;
    const ux = (fx - ax) / len;
    const uy = (fy - ay) / len;
    const along = dx * ux + dy * uy;
    const px = dx - along * ux;
    const py = dy - along * uy;
    const pts = l.points.slice();
    pts[ai] += dx;
    pts[ai + 1] += dy;
    pts[fi] += px;
    pts[fi + 1] += py;
    anchoredMoves.set(l.id, pts);
    for (const nb of neighborsAtPoint(pageLines, l.id, fx, fy)) {
      const arr = farMoves.get(nb.line.id) ?? [];
      arr.push({ vertexIndex: nb.vertexIndex, x: fx + px, y: fy + py });
      farMoves.set(nb.line.id, arr);
    }
  }
  const lines = s.lines.map((l) => {
    const anchored = anchoredMoves.get(l.id);
    if (anchored) return { ...l, points: anchored };
    const moves = farMoves.get(l.id);
    if (!moves) return l;
    const pts = l.points.slice();
    for (const m of moves) {
      pts[m.vertexIndex] = m.x;
      pts[m.vertexIndex + 1] = m.y;
    }
    return { ...l, points: pts };
  });
  return {
    ...base,
    lines,
    symbols: s.symbols.map((sy) => (sy.id === symId ? { ...sy, x: sy.x + dx, y: sy.y + dy } : sy)),
  };
}

export interface ViewTransform {
  scale: number;
  x: number;
  y: number;
}

export type SelectedKind =
  | 'line'
  | 'symbol'
  | 'branch'
  | 'transition'
  | 'annotation'
  | 'bend'
  | 'tag'
  | 'clamp'
  | 'cap'
  | 'measurement'
  | null;

export interface PendingBranchChoice {
  mainSubId: string;
  mainMaterial: string;
  mainDimension: string;
  branchDimension: string;
  x: number;
  y: number;
  angleDeg: number;
  /** Satt når popoveren redigerer en EKSISTERENDE avgreining (dobbeltklikk på
   * markøren) i stedet for å opprette en ny – se resolvePendingBranchChoice. */
  editId?: string;
  /** Gjeldende type ved redigering (kun satt sammen med editId), brukt til å
   * markere den aktive knappen i BranchChoicePopover. */
  currentFittingType?: BranchFittingType;
}

/** Hva høyreklikk-menyen ble åpnet PÅ – enten kroppen til et rør/kanal (fire valg:
 * ny avgrening/klammer/flytt/slett), eller pluss-håndtaket på en åpen ende (ett valg:
 * fortsett). `x,y` er punktet menyen/handlingen skal virke på (i bildekoordinater). */
export type CanvasMenuTarget =
  | { type: 'lineBody'; lineId: string; x: number; y: number; angleDeg: number }
  | { type: 'openEnd'; lineId: string; fromStart: boolean; x: number; y: number }
  | { type: 'ahuSide'; symbolId: string; side: AhuSide; x: number; y: number };

export interface CanvasMenuState {
  target: CanvasMenuTarget;
  /** Skjermankeret menyen posisjoneres fra (samme punkt som target.x/y i praksis, men
   * holdt separat slik at et framtidig menypunkt kan åpne på et annet punkt enn selve
   * kommandoens mål). */
  x: number;
  y: number;
}

/** Tegnedata som angre/gjenta opererer på – verktøy/visning/tema er bevisst utelatt. */
export interface DrawSnapshot {
  lines: LineEntity[];
  symbols: SymbolEntity[];
  transitions: TransitionEntity[];
  branches: BranchEntity[];
  bends: BendEntity[];
  annotations: AnnotationEntity[];
  tags: TagEntity[];
  clamps: ClampEntity[];
  caps: DuctCapEntity[];
  measurements: MeasurementEntity[];
  /** Med (fjerne en tegning er ellers ikke angrebart – tegningslisten var ikke en del
   * av angre-historikken før dette). */
  drawings: DrawingEntity[];
}

const MAX_HISTORY = 50;

const SETTINGS_KEY = 'mengdemaler-settings';

/** Hvor mange typer «Sist brukt»-raden husker. */
export const MAX_RECENT_LINE_TYPES = 6;

interface PersistedSettings {
  pipe: number;
  duct: number;
  pipeRenderStyle: PipeRenderStyle;
  theme: Theme;
  showAirflowArrows: boolean;
  /** Skjul tekst-etiketter for komponenter (overganger/avgreininger) på lerretet. */
  hideComponentLabels: boolean;
  /** Snap til strekene i selve PDF-tegningen (vektorgeometri). */
  pdfSnap: boolean;
  suppressOffLineWarning: boolean;
  /** «Ikke vis igjen» for vinkellås-tipset som popper opp når man begynner å tegne. */
  hideShiftTip: boolean;
  customSystems: string[];
  /** Egendefinerte dimensjoner lagt til per underkategori (f.eks. runde Ø-mål eller
   * rektangulære BxH-mål for kanaler som ikke finnes i standardsettet). */
  customDimensions: Record<string, string[]>;
  /** Egendefinerte farger per underkategori (subId → hex), overstyrer standardfargen
   * i CATEGORIES-katalogen. */
  customColors: Record<string, string>;
  /** Brukerens egendefinerte komponenter (symboler) – globalt bibliotek, akkurat som
   * customSystems/customDimensions. Se CustomComponentDef i types.ts. */
  customComponents: CustomComponentDef[];
  /** Sett inn klammer/gjengestag automatisk på nye kanaler/rør som tegnes. */
  autoInsertClamps: boolean;
  /** Avstand (mm) mellom klammer, per bygningsdel-type. */
  clampSpacing: { pipe: number; duct: number };
  /** Standard gjengestag-diameter (mm) for nye klammer. */
  clampRodDiameter: number;
  /** Standard gjengestag-lengde (mm) for nye klammer. */
  clampRodLengthMm: number;
  /** Gruppering/sortering av mengdelista – gjelder også Excel/PDF-eksport, se quantityGroups.ts. */
  quantityGroupBy: GroupBy;
  quantitySortBy: SortBy;
  quantitySortDir: SortDir;
  /** Globale standardvalg av materiale/dimensjon per underkategori. Dette er et
   *  STANDARDLAG – et tilbuds eget snapshot legger seg oppå (se importSnapshot),
   *  slik at et nytt tilbud arver dine vaner mens et lagret tilbud beholder sine. */
  lineConfig: Record<string, { material: string; dimension: string }>;
  /** Sist brukte rør-/kanaltyper, nyeste først. */
  recentLineTypes: RecentLineType[];
}

function loadSettings(): PersistedSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return defaultSettings();
    const parsed = JSON.parse(raw);
    return {
      pipe: typeof parsed.pipe === 'number' ? parsed.pipe : DEFAULT_STANDARD_LENGTHS.pipe,
      duct: typeof parsed.duct === 'number' ? parsed.duct : DEFAULT_STANDARD_LENGTHS.duct,
      pipeRenderStyle:
        parsed.pipeRenderStyle === 'flat' || parsed.pipeRenderStyle === 'cylinder'
          ? parsed.pipeRenderStyle
          : DEFAULT_PIPE_RENDER_STYLE,
      theme: parsed.theme === 'dark' ? 'dark' : DEFAULT_THEME,
      showAirflowArrows: typeof parsed.showAirflowArrows === 'boolean' ? parsed.showAirflowArrows : true,
      hideComponentLabels:
        typeof parsed.hideComponentLabels === 'boolean' ? parsed.hideComponentLabels : false,
      pdfSnap: typeof parsed.pdfSnap === 'boolean' ? parsed.pdfSnap : true,
      suppressOffLineWarning:
        typeof parsed.suppressOffLineWarning === 'boolean' ? parsed.suppressOffLineWarning : false,
      hideShiftTip: typeof parsed.hideShiftTip === 'boolean' ? parsed.hideShiftTip : false,
      customSystems: Array.isArray(parsed.customSystems)
        ? parsed.customSystems.filter((c: unknown) => typeof c === 'string')
        : [],
      customDimensions:
        parsed.customDimensions && typeof parsed.customDimensions === 'object'
          ? Object.fromEntries(
              Object.entries(parsed.customDimensions as Record<string, unknown>).filter(
                (entry): entry is [string, string[]] =>
                  Array.isArray(entry[1]) && entry[1].every((d) => typeof d === 'string'),
              ),
            )
          : {},
      lineConfig:
        parsed.lineConfig && typeof parsed.lineConfig === 'object'
          ? Object.fromEntries(
              // Migrer nøkkelen (gammel underkategori-id) FØR gyldighets-sjekken under –
              // ellers ville en gyldig gammel id blitt kastet fordi den ikke lenger
              // finnes i SUBCATEGORIES.
              Object.entries(parsed.lineConfig as Record<string, unknown>)
                .map(([id, v]) => [migrateSubId(id), v] as [string, unknown])
                .filter(
                  (entry): entry is [string, { material: string; dimension: string }] => {
                    // Avvis underkategorier som ikke finnes lenger – ellers mates et
                    // ugyldig materiale inn i getBendAngles/dimensionsForMaterial.
                    if (!Object.prototype.hasOwnProperty.call(SUBCATEGORIES, entry[0])) return false;
                    const v = entry[1] as { material?: unknown; dimension?: unknown } | null;
                    return !!v && typeof v.material === 'string' && typeof v.dimension === 'string';
                  },
                ),
            )
          : {},
      recentLineTypes: Array.isArray(parsed.recentLineTypes)
        ? (parsed.recentLineTypes as unknown[])
            .map((r) =>
              r && typeof r === 'object' && typeof (r as RecentLineType).subId === 'string'
                ? { ...(r as RecentLineType), subId: migrateSubId((r as RecentLineType).subId) }
                : r,
            )
            .filter(
              (r): r is RecentLineType =>
                !!r &&
                typeof r === 'object' &&
                typeof (r as RecentLineType).subId === 'string' &&
                Object.prototype.hasOwnProperty.call(SUBCATEGORIES, (r as RecentLineType).subId) &&
                typeof (r as RecentLineType).material === 'string' &&
                typeof (r as RecentLineType).dimension === 'string',
            )
            .slice(0, MAX_RECENT_LINE_TYPES)
        : [],
      customColors:
        parsed.customColors && typeof parsed.customColors === 'object'
          ? Object.fromEntries(
              Object.entries(parsed.customColors as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string',
              ),
            )
          : {},
      customComponents: Array.isArray(parsed.customComponents)
        ? parsed.customComponents.filter(
            (c: unknown): c is CustomComponentDef =>
              !!c &&
              typeof c === 'object' &&
              typeof (c as CustomComponentDef).id === 'string' &&
              typeof (c as CustomComponentDef).label === 'string' &&
              ((c as CustomComponentDef).kind === 'pipe' || (c as CustomComponentDef).kind === 'duct') &&
              typeof (c as CustomComponentDef).glyphShape === 'string' &&
              typeof (c as CustomComponentDef).color === 'string' &&
              Array.isArray((c as CustomComponentDef).fields),
          )
        : [],
      autoInsertClamps: typeof parsed.autoInsertClamps === 'boolean' ? parsed.autoInsertClamps : false,
      clampSpacing: {
        pipe:
          parsed.clampSpacing && typeof parsed.clampSpacing.pipe === 'number'
            ? parsed.clampSpacing.pipe
            : DEFAULT_CLAMP_SPACING.pipe,
        duct:
          parsed.clampSpacing && typeof parsed.clampSpacing.duct === 'number'
            ? parsed.clampSpacing.duct
            : DEFAULT_CLAMP_SPACING.duct,
      },
      clampRodDiameter:
        typeof parsed.clampRodDiameter === 'number' ? parsed.clampRodDiameter : DEFAULT_CLAMP_ROD_DIAMETER,
      clampRodLengthMm: typeof parsed.clampRodLengthMm === 'number' ? parsed.clampRodLengthMm : CLAMP_ROD_LENGTH_MM,
      quantityGroupBy:
        parsed.quantityGroupBy === 'dimension' || parsed.quantityGroupBy === 'material'
          ? parsed.quantityGroupBy
          : 'system',
      quantitySortBy:
        parsed.quantitySortBy === 'length' || parsed.quantitySortBy === 'count' ? parsed.quantitySortBy : 'name',
      quantitySortDir: parsed.quantitySortDir === 'desc' ? 'desc' : 'asc',
    };
  } catch {
    return defaultSettings();
  }
}

function defaultSettings(): PersistedSettings {
  return {
    ...DEFAULT_STANDARD_LENGTHS,
    pipeRenderStyle: DEFAULT_PIPE_RENDER_STYLE,
    theme: DEFAULT_THEME,
    showAirflowArrows: true,
    hideComponentLabels: false,
    pdfSnap: true,
    suppressOffLineWarning: false,
    hideShiftTip: false,
    customSystems: [],
    customDimensions: {},
    customColors: {},
    customComponents: [],
    autoInsertClamps: false,
    clampSpacing: { ...DEFAULT_CLAMP_SPACING },
    clampRodDiameter: DEFAULT_CLAMP_ROD_DIAMETER,
    clampRodLengthMm: CLAMP_ROD_LENGTH_MM,
    quantityGroupBy: 'system',
    quantitySortBy: 'name',
    quantitySortDir: 'asc',
    lineConfig: {},
    recentLineTypes: [],
  };
}

function saveSettings(settings: PersistedSettings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignorer (f.eks. privat nettlesing uten lagringstilgang)
  }
}

/** Bygger og lagrer hele settings-blob-en fra nåværende state, med ev. felt overstyrt –
 * brukes av alle setters under så hver av dem ikke selv må huske å spre inn alle feltene. */
function persistSettings(s: AppState, overrides: Partial<PersistedSettings> = {}) {
  saveSettings({
    pipe: s.standardLengths.pipe,
    duct: s.standardLengths.duct,
    pipeRenderStyle: s.pipeRenderStyle,
    theme: s.theme,
    showAirflowArrows: s.showAirflowArrows,
    hideComponentLabels: s.hideComponentLabels,
    pdfSnap: s.pdfSnap,
    suppressOffLineWarning: s.suppressOffLineWarning,
    hideShiftTip: s.hideShiftTip,
    customSystems: s.customSystems,
    customDimensions: s.customDimensions,
    customColors: s.customColors,
    customComponents: s.customComponents,
    autoInsertClamps: s.autoInsertClamps,
    clampSpacing: s.clampSpacing,
    clampRodDiameter: s.clampRodDiameter,
    clampRodLengthMm: s.clampRodLengthMm,
    quantityGroupBy: s.quantityGroupBy,
    quantitySortBy: s.quantitySortBy,
    quantitySortDir: s.quantitySortDir,
    lineConfig: s.lineConfig,
    recentLineTypes: s.recentLineTypes,
    ...overrides,
  });
}

interface AppState {
  // Dokument
  /** Alle tegninger i tilbudet (hver som regel én side av en opplastet PDF) – se
   * DrawingEntity i types.ts. `currentPage` er id-en til DEN AKTIVE av dem; alle
   * eksisterende `entity.page === currentPage`-filtre i appen virker derfor uendret. */
  drawings: DrawingEntity[];
  /** Rå pdf.js-dokumenter, nøklet på DrawingEntity.pdfId – kan holde FLERE opplastede
   * PDF-er samtidig (ett tilbud kan ha tegninger fra flere filer). */
  pdfDocs: Record<string, PdfDoc>;
  /** Bekvemmelighetsfelt = pdfDocs[aktivTegning.pdfId] ?? null, holdt i synk av
   * setPage/addPdf/attachPdfDocs – gjør at all eksisterende kode som leser `s.pdfDoc`
   * (f.eks. «er noen tegning lastet»-sjekker) fortsatt virker uendret. */
  pdfDoc: PdfDoc | null;
  /** = aktiv tegnings navn (DrawingEntity.name), eller null uten noen tegning. */
  fileName: string | null;
  /** = drawings.length. */
  numPages: number;
  /** Id-en til DEN AKTIVE tegningen (DrawingEntity.id) – IKKE et rått PDF-sidetall. */
  currentPage: number;
  pageImage: HTMLCanvasElement | null;
  pageWidth: number;
  pageHeight: number;
  isLoading: boolean;
  error: string | null;

  // Målestokk
  scale: ScaleState;
  /** Resultat av automatisk PDF-tekstsøk (uavhengig av hva som er aktivt valgt) */
  autoDetected: ScaleState | null;
  isScanning: boolean;

  // Entiteter
  lines: LineEntity[];
  symbols: SymbolEntity[];
  /** Automatisk genererte overganger der dimensjon endres midt i en tegnet linje */
  transitions: TransitionEntity[];
  /** Automatisk genererte avgreiningsdeler (T-rør/45°-grenrør/påstikk/T-kanal) */
  branches: BranchEntity[];
  /** Automatisk genererte bend-markører der retningen endrer seg mellom to rette segmenter */
  bends: BendEntity[];
  /** Frittstående markup (tekst/sky) – påvirker ikke mengdelisten */
  annotations: AnnotationEntity[];
  /** Merkelapper (tags) med leaderlinje, festet til rør/kanaler – viser rørtype/dimensjon */
  tags: TagEntity[];
  /** Klammer (bæring) for rør/kanaler, med tilhørende gjengestag – auto-generert ved
   * tegning når «Klammer/gjengestag»-innstillingen er på, kan flyttes/slettes manuelt */
  clamps: ClampEntity[];
  /** Blending (endelokk) på åpne kanalender – se DuctCapEntity. */
  caps: DuctCapEntity[];
  /** Frittstående mål (punkt-til-punkt avstand / rom-areal) – påvirker ikke mengdelisten */
  measurements: MeasurementEntity[];

  // Verktøy / utvalg
  tool: ToolMode;
  selectedId: string | null;
  selectedKind: SelectedKind;
  /** Sist valgt materiale/dimensjon per underkategori, satt via verktøylinjens nedtrekksmeny */
  lineConfig: Record<string, { material: string; dimension: string }>;
  /** Sist brukte rør-/kanaltyper, nyeste først – deles av «Sist brukt»-raden og R/K-tastene. */
  recentLineTypes: RecentLineType[];
  /** Sist brukte feltverdier (dimensjon, lengde, luftmengde osv.) per utstyrstype, satt via
   * utstyr-HUD-en før plassering – gjør at man slipper å skrive inn dimensjon på nytt for
   * hvert spjeld/ventil/lyddemper man plasserer av samme type. */
  symbolConfig: Record<string, Record<string, string | number>>;
  /** Id til symbolet musepekeren henger over, for hover-tooltip */
  hoveredSymbolId: string | null;
  /** Flervalg av linje-id-er (additivt til selectedId/selectedKind – shift-klikk/gummibånd) */
  multiSelection: Set<string>;
  /** Kategorikoder (f.eks. "31") som er skjult fra lerretet – kun en visningsfilter, påvirker ikke mengdelisten */
  hiddenCategories: Set<string>;
  /** Hvilke fag som er tilgjengelige i dette tilbudet (Innstillinger). Et fag som er
   * slått av, skjules helt: verktøyene i venstremenyen, symbolene i biblioteket og
   * alt av det faget på lerretet (rør/kanaler, deler, utstyr, klammer, tagger).
   * Ingenting slettes, og mengdelista/eksporten er uberørt. Lagres per tilbud. */
  disciplines: Disciplines;
  setDiscipline: (kind: 'pipe' | 'duct', on: boolean) => void;

  /** Angre/gjenta-historikk over tegnedata (lines/symbols/transitions/branches) */
  history: { past: DrawSnapshot[]; future: DrawSnapshot[] };
  /** Sann under en pågående dra-gest, for å samle kontinuerlige oppdateringer til ett angre-steg */
  historyPaused: boolean;

  // Standardlengder for automatiske skjøter (konfigurerbart via innstillingsdialogen)
  standardLengths: { pipe: number; duct: number };
  settingsDialogOpen: boolean;
  /** Diagnostikkdialog som viser hva den opplastede PDF-en faktisk inneholder.
   *  Bevisst ikke persistert – en diagnostikk skal aldri stå åpen etter reload. */
  pdfAnalysisDialogOpen: boolean;
  /** Skjuler verktøylinje/lerret og lar mengdelisten fylle hele arbeidsflaten */
  focusMode: boolean;
  /** Visningsstil for tegnede rør/kanaler: 3D-sylinder eller enkel strek (med symboler) */
  pipeRenderStyle: PipeRenderStyle;
  /** Fargetema for tegneverktøyet (lys er standard) */
  theme: Theme;
  /** Vis luftrettings-piler på tilluft-/avtrekksventiler */
  showAirflowArrows: boolean;
  /** Skjul tekst-etiketter for komponenter (overganger/avgreininger) på lerretet */
  hideComponentLabels: boolean;
  /** Snap til strekene i PDF-tegningen (av/på med S eller knappen i toppbaren). */
  pdfSnap: boolean;
  /** Status for innlesing av PDF-strekene på aktiv side (ikke lagret). `none` betyr at
   * siden ikke har vektorstreker – typisk en skannet tegning. */
  pdfSnapStatus: { state: 'idle' | 'loading' | 'ready' | 'none' | 'error'; segments: number };
  setPdfSnapStatus: (status: { state: 'idle' | 'loading' | 'ready' | 'none' | 'error'; segments: number }) => void;
  /** Modus for arealmåling: fri polygon eller rektangel (klikk-og-dra) */
  areaMeasureMode: 'free' | 'rect';
  /** Egendefinerte systemkoder (f.eks. «360.001») som kan velges på rør/kanaler/utstyr */
  customSystems: string[];
  /** Egendefinerte dimensjoner lagt til per underkategori (runde eller rektangulære kanalmål osv.) */
  customDimensions: Record<string, string[]>;
  /** Egendefinerte farger per underkategori (subId → hex), overstyrer standardfargen i katalogen. */
  customColors: Record<string, string>;
  /** Brukerens egendefinerte komponenter (symboler) – globalt bibliotek. */
  customComponents: CustomComponentDef[];
  /** Sett inn klammer/gjengestag automatisk på nye kanaler/rør som tegnes. */
  autoInsertClamps: boolean;
  /** Avstand (mm) mellom klammer, per bygningsdel-type. */
  clampSpacing: { pipe: number; duct: number };
  /** Standard gjengestag-diameter (mm) for nye klammer. */
  clampRodDiameter: number;
  /** Standard gjengestag-lengde (mm) for nye klammer. */
  clampRodLengthMm: number;
  /** Gruppering/sortering av mengdelista – gjelder også Excel/PDF-eksport. */
  quantityGroupBy: GroupBy;
  quantitySortBy: SortBy;
  quantitySortDir: SortDir;
  /** Sist brukt stil for nye annotasjoner/markup, per type. Én felles form (ikke alle
   * felt er relevante for alle typer – f.eks. leser tekst-typene kun fontSize, mens
   * former leser strokeWidth) holder typingen enkel og gjenbrukbar. */
  annotationConfig: Record<
    AnnotationType,
    { color: string; strokeWidth: number; fontSize: number; opacity: number; lineStyle: LineStyleId }
  >;

  // Ventende valg av avgreiningstype for kanaler (påstikk/T-kanal)
  pendingBranchChoice: PendingBranchChoice | null;
  /** Høyreklikk-menyen på et rør/kanal eller på pluss-håndtaket på en åpen ende. Ren
   * UI-tilstand – IKKE del av DrawSnapshot, ingen recordHistory, angre/gjenta bryr seg
   * ikke om den. Modellert på pendingBranchChoice, men holder en callback-fri "target"
   * (selve kommandoene kjøres i PdfCanvas, som har tegnesesjonens tilstand). */
  canvasMenu: CanvasMenuState | null;
  /** Utstyr som er klikket inn et sted uten kanal/rør under – venter på bekreftelse */
  pendingOffLineSymbol: { type: SymbolType; x: number; y: number; systemId?: string } | null;
  /** Om bekreftelsesdialogen for utstyr-uten-kanal er slått av av brukeren */
  suppressOffLineWarning: boolean;
  /** Om vinkellås-tipset (som popper opp når man begynner å tegne et rør/kanal) er
   * slått av av brukeren – «Ikke vis igjen»-knappen i tipset selv. */
  hideShiftTip: boolean;
  setHideShiftTip: (hide: boolean) => void;

  // Visning (Konva stage-transform)
  view: ViewTransform;
  /** Synlig lerret-størrelse i piksler (satt av PdfCanvas' ResizeObserver), brukt til
   * å sentrere zoom-knappene på midten av det synlige området i stedet for origo. */
  stageSize: { width: number; height: number };

  // Dialog / kalibrering
  scaleDialogOpen: boolean;
  scaleDialogTab: 'auto' | 'manual' | 'calibrate';
  calibrationDistancePx: number | null;

  // Tilpass-til-skjerm-signal (økes for å be canvas refitte)
  fitSignal: number;

  /** Fangede PNG-er (data-URL), ett per tegning (matchet på `drawingId`), satt rett
   * før «Skriv ut / PDF» kalles – PrintableReport viser dem i hver sin seksjon i
   * utskriften. Nullstilles etterpå (ikke persistert, kun et forbigående
   * utskrifts-øyeblikksbilde). */
  printSections: { drawingId: number; image: string | null }[] | null;

  // Actions
  beginLoad: () => void;
  /** Legger til en NYLIG opplastet PDF som én ny tegning per side – i MOTSETNING til
   * gamle loadDocument sletter denne INGENTING (andre tegningers linjer/symboler/
   * annotasjoner osv. er upåvirket, siden de er skilt på `page`). Aktiverer den
   * første nye siden. `detected` (samme verdi for alle nye sider – se PLAN.md C-Flere
   * tegninger) kan justeres per tegning etterpå via ScaleDialog. */
  /** Returnerer den nye pdfId-en, slik at kalleren kan lagre PDF-bytene under den
   * (se lib/pdfStorage.ts – TopBar.onFile). */
  addPdf: (doc: PdfDoc, fileName: string, numPages: number, detected: ScaleState | null) => string;
  /** Gir en tegning nytt navn. */
  renameDrawing: (id: number, name: string) => void;
  /** Fjerner én tegning: alle dens entiteter (linjer/symboler/annotasjoner/tagger/
   * klammer/blendinger/målinger) slettes, og selve tegningen fjernes fra listen. Var
   * den aktive, aktiveres en annen (eller ingen, er det den siste). Returnerer
   * pdfId-en HVIS ingen annen tegning lenger bruker den PDF-en (kalleren kan da også
   * slette selve PDF-bytene, se lib/pdfStorage.ts) – ellers null. */
  removeDrawing: (id: number) => string | null;
  setError: (msg: string) => void;
  setPageImage: (canvas: HTMLCanvasElement, w: number, h: number) => void;
  /** Bytter aktiv tegning (n = DrawingEntity.id, IKKE et rått PDF-sidetall). */
  setPage: (n: number) => void;
  rescanAutoScale: () => Promise<void>;
  /** Setter gjenopprettede PDF-dokumenter uten å nullstille mengdedata (brukes ved
   * gjenåpning av tilbud) – ett per pdfId som forekommer i `drawings`. */
  attachPdfDocs: (docs: Record<string, PdfDoc>) => void;

  setScale: (s: ScaleState) => void;
  openScaleDialog: (tab: 'auto' | 'manual' | 'calibrate') => void;
  closeScaleDialog: () => void;
  setCalibrationDistance: (px: number) => void;

  setTool: (t: ToolMode) => void;
  select: (id: string, kind: Exclude<SelectedKind, null>) => void;
  clearSelection: () => void;

  /** Velger materiale + dimensjon for en underkategori og aktiverer linjeverktøyet */
  setLineSelection: (subId: string, material: string, dimension: string) => void;
  /** Oppdaterer kun dimensjonen for en underkategoris aktive verktøykonfigurasjon (brukes ved bytte midt i tegning) */
  updateLineConfigDimension: (subId: string, dimension: string) => void;

  addLine: (
    subId: string,
    points: number[],
    material?: string,
    dimension?: string,
    systemId?: string,
  ) => void;
  /** Tegner en ferdig (evt. fleir-punkts) polylinje som separate rette 2-punkts
   * rør-/kanalsegmenter (ett per strekk), à la Revit – hvert rett strekk er sin egen
   * enhet som kan velges/måles for seg, mens bend mellom dem lagres som egne
   * BendEntity-markører (brukt i mengdelisten og for visning). `anchor` er det
   * forrige punktet på et rør/kanal man fortsetter fra (extend/continue) – brukes
   * kun til å beregne en ev. bend akkurat i skjøtepunktet, uten å duplisere det
   * gamle segmentet. */
  addLineRun: (
    subId: string,
    points: number[],
    material?: string,
    dimension?: string,
    systemId?: string,
    anchor?: { x: number; y: number },
    /** Kanalen er tegnet ut fra en port på dette utstyret – første segments START
     * ankres i det (følger utstyret ved flytting, se applySymbolMove). */
    startAnchorSymbolId?: string,
  ) => void;
  /** Deler en linje i to ved (x,y) – brukt både av midtpunkt-håndtaket (legge til et
   * knekkpunkt) og «Del»-verktøyet (klikk hvor som helst på et rør/kanal for å dele
   * det, typisk for å endre dimensjon fra delepunktet – se `updateLineProps`, som
   * automatisk setter inn en overgang der dimensjonen deretter endres). `selectHalf`
   * velger hvilken halvdel (om noen) som skal markeres etterpå. */
  splitLineAt: (id: string, x: number, y: number, selectHalf?: 'a' | 'b' | 'none') => void;
  updateLinePoints: (id: string, points: number[]) => void;
  /** Flytter ETT endepunkt (vertexIndex 0 eller points.length-2) av en linje. I
   * motsetning til updateLinePoints strekker denne enhver nabo som delte akkurat det
   * gamle punktet med til det nye, og flytter/regner om bend-markøren i skjøtet –
   * samme «skjøting»-regel som kropp-drag (applySingleLineMove) bruker, se
   * applyVertexMove. `detach: true` (Alt-tasten) gir den gamle, naive oppførselen –
   * kun denne linjas eget punkt endres, naboen står igjen – som en bevisst
   * frakobling. Kalles per frame under drag (billig, O(sidens linjer)); selve
   * historikk-batchingen gjøres av kalleren (onVertexDragStart/-End). */
  moveLineVertex: (lineId: string, vertexIndex: number, x: number, y: number, opts?: { detach?: boolean }) => void;
  /** Trim/Forleng, trim-halvparten: flytter enden MOTSATT av `keep` til (x,y) – i
   * motsetning til moveLineVertex strekkes IKKE naboer med, siden hensikten nettopp er
   * å kutte bort stubben, ikke bevare den. Bend/overgang ved den forkastede enden
   * fjernes etter samme regel som ved sletting (pruneOrphanFittings); klammer/tagger/
   * montert utstyr som lå PÅ selve den forkastede stubben slettes (kan ikke reprojiseres
   * – geometrien der er borte), mens de på den bevarte siden er upåvirket. */
  trimLineTo: (lineId: string, keep: 'start' | 'end', x: number, y: number) => void;
  /** Store-action-varianten av C5-motoren – egen recordHistory()/set(), for kallere som
   * bruker den ALENE (ikke foldet inn i en annen handlings egen set()). Returnerer
   * rapporten slik at kalleren (typisk Trim/Forleng eller Align) kan følge opp
   * `ambiguous`/`systemMix` med sin egen UI. */
  reconcileFittingsAt: (points: { x: number; y: number }[], opts?: ReconcileOpts) => ReconcileReport;
  updateLineProps: (
    id: string,
    patch: Partial<Pick<LineEntity, 'subId' | 'material' | 'dimension' | 'systemId'>>,
  ) => void;

  addSymbol: (
    type: SymbolType,
    x: number,
    y: number,
    rotation?: number,
    mountedLineId?: string,
    systemId?: string,
  ) => void;
  /** Oppdaterer sist brukte feltverdier for en utstyrstype (dimensjon, lengde osv.),
   * brukt som forhåndsutfylt verdi for nye plasseringer av samme type. */
  setSymbolConfig: (type: SymbolType, patch: Record<string, string | number>) => void;
  updateSymbol: (
    id: string,
    patch: Partial<Pick<SymbolEntity, 'x' | 'y' | 'rotation' | 'systemId'>> & {
      props?: Partial<Record<string, string | number>>;
    },
  ) => void;
  setHoveredSymbol: (id: string | null) => void;
  /** Plasserer utstyr, men ber om bekreftelse først hvis det ikke er montert på et rør/kanal
   * (med mindre brukeren har slått av advarselen). */
  placeSymbolWithGuard: (
    type: SymbolType,
    x: number,
    y: number,
    rotation?: number,
    mountedLineId?: string,
    systemId?: string,
  ) => void;
  confirmPendingOffLineSymbol: (suppressFuture: boolean) => void;
  cancelPendingOffLineSymbol: () => void;
  setShowAirflowArrows: (show: boolean) => void;
  setHideComponentLabels: (hide: boolean) => void;
  setPdfSnap: (on: boolean) => void;
  /** «Smart dimensjon»: utstyr som plasseres PÅ et rør/en kanal får automatisk samme
   * dimensjon som røret/kanalen, i stedet for sist brukte verdi. */
  smartSymbolDimension: boolean;
  setSmartSymbolDimension: (on: boolean) => void;
  setAreaMeasureMode: (mode: 'free' | 'rect') => void;
  addCustomSystem: (code: string) => void;
  removeCustomSystem: (code: string) => void;
  addCustomDimension: (subId: string, dimension: string) => void;
  removeCustomDimension: (subId: string, dimension: string) => void;
  setCustomColor: (subId: string, color: string) => void;
  resetCustomColor: (subId: string) => void;
  /** Lager en ny egendefinert komponent i brukerens bibliotek. Genererer en stabil
   * `custom:<uuid>`-id og dedupliserer på label (case-insensitivt). */
  addCustomComponent: (def: Omit<CustomComponentDef, 'id'>) => void;
  /** Sletter en egendefinert komponent-DEFINISJON fra biblioteket. Symboler som
   * allerede er plassert på tegningen beholder sin `type`-referanse (blir en
   * dinglende type – håndteres trygt av symbolDefFor/glyphShapeFor med
   * "Ukjent komponent"-fallback), de fjernes IKKE fra tegningen automatisk. */
  removeCustomComponent: (id: string) => void;

  addAnnotation: (
    type: AnnotationType,
    x: number,
    y: number,
    extra?: Partial<
      Pick<AnnotationEntity, 'text' | 'width' | 'height' | 'rotation' | 'points' | 'fill' | 'opacity' | 'lineStyle'>
    >,
  ) => void;
  updateAnnotation: (id: string, patch: Partial<AnnotationEntity>) => void;
  setAnnotationConfig: (
    type: AnnotationType,
    patch: Partial<{ color: string; fontSize: number; strokeWidth: number; opacity: number; lineStyle: LineStyleId }>,
  ) => void;

  addTransition: (
    subId: string,
    material: string,
    fromDimension: string,
    toDimension: string,
    x: number,
    y: number,
  ) => void;

  addBranch: (
    subId: string,
    material: string,
    dimension: string,
    branchDimension: string,
    fittingType: BranchFittingType,
    x: number,
    y: number,
    angleDeg: number,
  ) => void;
  /** Endrer en eksisterende avgreining – i praksis kun fittingType (påstikk↔T-kanal
   * for kanal, T-rør↔45°-grenrør for rør), satt via dobbeltklikk på markøren. */
  updateBranch: (
    id: string,
    patch: Partial<Pick<BranchEntity, 'fittingType' | 'dimension' | 'branchDimension' | 'angleDeg'>>,
  ) => void;
  setPendingBranchChoice: (choice: PendingBranchChoice | null) => void;
  setCanvasMenu: (menu: CanvasMenuState | null) => void;
  resolvePendingBranchChoice: (fittingType: BranchFittingType) => void;
  addTag: (lineId: string, x: number, y: number) => void;
  updateTagLabel: (id: string, labelX: number, labelY: number) => void;
  /** Flytter valgt tag-etikett med (dx,dy) via piltastene. */
  nudgeTag: (id: string, dx: number, dy: number, recordAsNewStep: boolean) => void;
  addClamp: (lineId: string, x: number, y: number, angleDeg: number, dimension: string) => void;
  updateClampPosition: (id: string, x: number, y: number) => void;
  /** Flytter valgt klammer med (dx,dy) via piltastene. */
  nudgeClamp: (id: string, dx: number, dy: number, recordAsNewStep: boolean) => void;
  /** Blender (setter endelokk på) en åpen kanalende – høyreklikk-menyen på pluss-
   * håndtaket for en åpen ende (se CanvasMenuTarget). Nekter stille hvis enden allerede
   * er blendet (kan skje ved en rask dobbel-kommando), i stedet for å lage en duplikat. */
  addCap: (lineId: string, fromStart: boolean) => void;
  addMeasurement: (type: MeasurementType, points: number[]) => void;
  /** Flytter valgt(e) linje(r) med (dx,dy) – flytter automatisk med hele den
   * sammenhengende rør-/kanalstrekningen (delte endepunkter), samt tilhørende
   * bend-/overgangs-/avgreiningsmarkører, tagger og montert utstyr, slik at
   * alt fortsatt henger sammen visuelt etter flyttingen. */
  nudgeSelected: (dx: number, dy: number, recordAsNewStep: boolean) => void;
  /** Flytter KUN én linje med (dx,dy). Tilkoblede naboer strekkes (kun det delte
   * endepunktet følger med, den andre enden står stille), og skjøt-markører,
   * monterte symboler og tagger på den flyttede linjen følger med – slik at kun
   * den valgte kanalen flyttes mens resten fortsatt henger sammen. */
  moveSingleLine: (lineId: string, dx: number, dy: number, recordAsNewStep: boolean) => void;
  /** Flytter HELE gjeldende utvalg (linjer, utstyr, markup, mål – ikke bare linjer) med
   * (dx,dy), med samme koblingsbevaring som Flytt-verktøyet og piltastene bruker.
   * Dispatcher internt til enten den vinkelbevarende én-linje-semantikken eller den
   * rigide fler-entitets-semantikken, avhengig av hva som er valgt (se planMove). */
  moveSelection: (dx: number, dy: number, recordAsNewStep?: boolean) => void;

  setStandardLength: (kind: 'pipe' | 'duct', mm: number) => void;
  setAutoInsertClamps: (on: boolean) => void;
  setClampSpacing: (kind: 'pipe' | 'duct', mm: number) => void;
  setClampRodDiameter: (mm: number) => void;
  setClampRodLengthMm: (mm: number) => void;
  updateClampProps: (id: string, patch: Partial<Pick<ClampEntity, 'rodDiameter' | 'rodLengthMm'>>) => void;
  setQuantityGroupBy: (v: GroupBy) => void;
  setQuantitySortBy: (v: SortBy) => void;
  setQuantitySortDir: (v: SortDir) => void;
  setPipeRenderStyle: (style: PipeRenderStyle) => void;
  setTheme: (theme: Theme) => void;
  openSettingsDialog: () => void;
  closeSettingsDialog: () => void;
  openPdfAnalysisDialog: () => void;
  closePdfAnalysisDialog: () => void;
  toggleFocusMode: () => void;

  deleteSelected: () => void;
  clearAll: () => void;

  // Angre/gjenta
  beginHistoryBatch: () => void;
  endHistoryBatch: () => void;
  undo: () => void;
  redo: () => void;

  // Lag/synlighet
  toggleCategoryVisibility: (code: string) => void;

  // Flervalg + bulk-redigering
  setMultiSelection: (ids: string[]) => void;
  toggleMultiSelect: (id: string) => void;
  clearMultiSelection: () => void;
  deleteMany: (ids: string[]) => void;
  updateManyLineProps: (
    ids: string[],
    patch: Partial<Pick<LineEntity, 'subId' | 'material' | 'dimension' | 'systemId'>>,
  ) => void;
  /** Dupliserer hele gjeldende utvalg forskjøvet med (dx,dy) – brukes av
   * Kopier-verktøyet. Kryssreferanser (tag/klammer → lineId, utstyr →
   * mountedLineId) remappes til KOPIEN av linjen når linjen selv er med i
   * utvalget, ellers beholdes referansen til originalen. Ingen auto-utvidelse til
   * hele den sammenhengende strekningen – kopierer nøyaktig det som er markert,
   * siden kopiering direkte endrer mengdelisten. Utvalget blir kopiene etterpå. */
  duplicateSelection: (dx: number, dy: number) => void;

  setView: (v: ViewTransform) => void;
  setStageSize: (size: { width: number; height: number }) => void;
  zoomBy: (factor: number) => void;
  requestFit: () => void;
  setPrintSections: (sections: { drawingId: number; image: string | null }[] | null) => void;

  /** Henter alt som kan lagres som JSON for det aktive tilbudet (ikke PDF-bytes/canvas). */
  exportSnapshot: () => TilbudSnapshot;
  /** Gjenoppretter mengdedata for et tilbud (eller tømmer alt hvis null). */
  importSnapshot: (snapshot: TilbudSnapshot | null) => void;
  /** Nullstiller hele arbeidsflaten (brukes når man bytter til et annet tilbud). */
  resetWorkspace: () => void;
}

export interface Disciplines {
  pipe: boolean;
  duct: boolean;
}
export const ALL_DISCIPLINES: Disciplines = { pipe: true, duct: true };

/** Kategorikodene (f.eks. «31», «36») som er skjult fordi faget deres er slått av. */
export function disabledCategoryCodes(d: Disciplines): string[] {
  return CATEGORIES.filter((c) => !d[c.kind]).map((c) => c.code);
}

export interface TilbudSnapshot {
  lines: LineEntity[];
  symbols: SymbolEntity[];
  transitions: TransitionEntity[];
  branches: BranchEntity[];
  bends: BendEntity[];
  annotations: AnnotationEntity[];
  tags: TagEntity[];
  clamps: ClampEntity[];
  caps: DuctCapEntity[];
  measurements: MeasurementEntity[];
  scale: ScaleState;
  lineConfig: Record<string, { material: string; dimension: string }>;
  symbolConfig: Record<string, Record<string, string | number>>;
  fileName: string | null;
  numPages: number;
  currentPage: number;
  /** Nytt felt (flere tegninger). Fravær (eldre lagrede tilbud) migreres i
   * importSnapshot til én tegning per side av den gamle enkelt-PDF-en. */
  drawings?: DrawingEntity[];
  /** Fag tilgjengelige i tilbudet. Fravær (eldre tilbud) = begge. */
  disciplines?: Disciplines;
}

const initialScale: ScaleState = { metersPerPixel: null, label: 'Ikke satt', source: 'none' };
/** Bygger `drawings` for et eldre lagret tilbud (fra FØR flere-tegninger-støtten) –
 * én tegning per side av den gamle enkelt-PDF-en, med tilbudets tidligere globale
 * målestokk kopiert inn på hver. `pdfId: 'legacy'` er en reservert verdi
 * lib/pdfStorage.ts kjenner igjen og slår opp PDF-bytene for på den GAMLE
 * bare-tilbudId-nøkkelen (bytene flyttes aldri fysisk – kun denne ene mappingen
 * peker tilbake til dem). Id-ene starter på 1, akkurat som de gamle side-tallene,
 * slik at eksisterende `entity.page`-verdier treffer riktig tegning uendret. */
function migrateDrawings(snapshot: TilbudSnapshot): DrawingEntity[] {
  if (snapshot.drawings) return snapshot.drawings;
  if (!snapshot.fileName || snapshot.numPages < 1) return [];
  return Array.from({ length: snapshot.numPages }, (_, i) => ({
    id: i + 1,
    name: snapshot.numPages > 1 ? `${snapshot.fileName} – side ${i + 1}` : snapshot.fileName!,
    pdfId: 'legacy',
    pdfPage: i + 1,
    scale: snapshot.scale,
  }));
}
/** Legger en type fremst i «sist brukt», deduperer på hele trippelen og kapper lista. */
function pushRecentLineType(list: RecentLineType[], next: RecentLineType): RecentLineType[] {
  const same = (r: RecentLineType) =>
    r.subId === next.subId && r.material === next.material && r.dimension === next.dimension;
  return [next, ...list.filter((r) => !same(r))].slice(0, MAX_RECENT_LINE_TYPES);
}

const initialSettings = loadSettings();

export const useStore = create<AppState>((set, get) => {
  /** Lagrer nåværende tegnedata på angre-stacken, med mindre vi er midt i en
   * dra-gest som bevisst samles til ett steg (se beginHistoryBatch/endHistoryBatch). */
  function recordHistory() {
    const s = get();
    if (s.historyPaused) return;
    const snapshot: DrawSnapshot = {
      lines: s.lines,
      symbols: s.symbols,
      transitions: s.transitions,
      branches: s.branches,
      bends: s.bends,
      annotations: s.annotations,
      tags: s.tags,
      clamps: s.clamps,
      caps: s.caps,
      measurements: s.measurements,
      drawings: s.drawings,
    };
    set((st) => ({
      history: { past: [...st.history.past.slice(-(MAX_HISTORY - 1)), snapshot], future: [] },
    }));
  }

  return {
  drawings: [],
  pdfDocs: {},
  pdfDoc: null,
  fileName: null,
  numPages: 0,
  currentPage: 1,
  pageImage: null,
  pageWidth: 0,
  pageHeight: 0,
  isLoading: false,
  error: null,

  scale: initialScale,
  autoDetected: null,
  isScanning: false,

  lines: [],
  symbols: [],
  transitions: [],
  branches: [],
  bends: [],
  annotations: [],
  tags: [],
  clamps: [],
  caps: [],
  measurements: [],

  tool: 'select',
  selectedId: null,
  selectedKind: null,
  lineConfig: initialSettings.lineConfig,
  recentLineTypes: initialSettings.recentLineTypes,
  symbolConfig: {},
  hoveredSymbolId: null,
  multiSelection: new Set<string>(),
  hiddenCategories: new Set<string>(),
  disciplines: ALL_DISCIPLINES,

  history: { past: [], future: [] },
  historyPaused: false,

  standardLengths: { pipe: initialSettings.pipe, duct: initialSettings.duct },
  settingsDialogOpen: false,
  pdfAnalysisDialogOpen: false,
  focusMode: false,
  pipeRenderStyle: initialSettings.pipeRenderStyle,
  theme: initialSettings.theme,
  showAirflowArrows: initialSettings.showAirflowArrows,
  hideComponentLabels: initialSettings.hideComponentLabels,
  pdfSnap: initialSettings.pdfSnap,
  pdfSnapStatus: { state: 'idle', segments: 0 },
  smartSymbolDimension: true,
  areaMeasureMode: 'free',
  customSystems: initialSettings.customSystems,
  customDimensions: initialSettings.customDimensions,
  customColors: initialSettings.customColors,
  customComponents: initialSettings.customComponents,
  autoInsertClamps: initialSettings.autoInsertClamps,
  clampSpacing: initialSettings.clampSpacing,
  clampRodDiameter: initialSettings.clampRodDiameter,
  clampRodLengthMm: initialSettings.clampRodLengthMm,
  quantityGroupBy: initialSettings.quantityGroupBy,
  quantitySortBy: initialSettings.quantitySortBy,
  quantitySortDir: initialSettings.quantitySortDir,
  annotationConfig: {
    text: { color: '#1a1a1a', strokeWidth: 2, fontSize: 14, opacity: 1, lineStyle: 'solid' },
    textbox: { color: '#1a1a1a', strokeWidth: 2, fontSize: 14, opacity: 1, lineStyle: 'solid' },
    callout: { color: '#1a1a1a', strokeWidth: 2, fontSize: 13, opacity: 1, lineStyle: 'solid' },
    cloud: { color: '#e74c3c', strokeWidth: 2, fontSize: 14, opacity: 1, lineStyle: 'solid' },
    line: { color: '#e74c3c', strokeWidth: 2, fontSize: 14, opacity: 1, lineStyle: 'solid' },
    arrow: { color: '#e74c3c', strokeWidth: 2, fontSize: 14, opacity: 1, lineStyle: 'solid' },
    ellipse: { color: '#e74c3c', strokeWidth: 2, fontSize: 14, opacity: 1, lineStyle: 'solid' },
    rect: { color: '#e74c3c', strokeWidth: 2, fontSize: 14, opacity: 1, lineStyle: 'solid' },
    polygon: { color: '#e74c3c', strokeWidth: 2, fontSize: 14, opacity: 1, lineStyle: 'solid' },
    highlight: { color: '#ffff00', strokeWidth: 0, fontSize: 14, opacity: 0.35, lineStyle: 'solid' },
  },

  pendingBranchChoice: null,
  canvasMenu: null,
  pendingOffLineSymbol: null,
  suppressOffLineWarning: initialSettings.suppressOffLineWarning,
  hideShiftTip: initialSettings.hideShiftTip,
  setHideShiftTip: (hide) => {
    set((s) => {
      persistSettings(s, { hideShiftTip: hide });
      return { hideShiftTip: hide };
    });
  },

  view: { scale: 1, x: 0, y: 0 },
  stageSize: { width: 800, height: 600 },

  scaleDialogOpen: false,
  scaleDialogTab: 'manual',
  calibrationDistancePx: null,

  fitSignal: 0,
  printSections: null,

  beginLoad: () => set({ isLoading: true, error: null }),

  attachPdfDocs: (docs) =>
    set((s) => {
      const pdfDocs = { ...s.pdfDocs, ...docs };
      const active = s.drawings.find((d) => d.id === s.currentPage);
      return {
        pdfDocs,
        pdfDoc: active ? (pdfDocs[active.pdfId] ?? null) : null,
        isLoading: false,
        error: null,
      };
    }),

  addPdf: (doc, fileName, numPages, detected) => {
    const pdfId = nextId('pdf');
    set((s) => {
      const startId = s.drawings.length > 0 ? Math.max(...s.drawings.map((d) => d.id)) + 1 : 1;
      const newDrawings: DrawingEntity[] = Array.from({ length: numPages }, (_, i) => ({
        id: startId + i,
        name: numPages > 1 ? `${fileName} – side ${i + 1}` : fileName,
        pdfId,
        pdfPage: i + 1,
        scale: detected ?? initialScale,
      }));
      const first = newDrawings[0];
      const drawings = [...s.drawings, ...newDrawings];
      return {
        pdfDocs: { ...s.pdfDocs, [pdfId]: doc },
        drawings,
        pdfDoc: doc,
        fileName: first.name,
        numPages: drawings.length,
        currentPage: first.id,
        isLoading: false,
        error: null,
        selectedId: null,
        selectedKind: null,
        multiSelection: new Set<string>(),
        scale: first.scale,
        autoDetected: detected,
      };
    });
    return pdfId;
  },

  renameDrawing: (id, name) =>
    set((s) => ({
      drawings: s.drawings.map((d) => (d.id === id ? { ...d, name } : d)),
      fileName: s.currentPage === id ? name : s.fileName,
    })),

  removeDrawing: (id) => {
    let orphanedPdfId: string | null = null;
    recordHistory();
    set((s) => {
      const removed = s.drawings.find((d) => d.id === id);
      if (!removed) return {};
      const drawings = s.drawings.filter((d) => d.id !== id);
      const stillUsesPdf = drawings.some((d) => d.pdfId === removed.pdfId);
      if (!stillUsesPdf) orphanedPdfId = removed.pdfId;
      const pdfDocs = stillUsesPdf ? s.pdfDocs : Object.fromEntries(Object.entries(s.pdfDocs).filter(([k]) => k !== removed.pdfId));
      const wasActive = s.currentPage === id;
      const nextActive = wasActive ? (drawings[0] ?? null) : (drawings.find((d) => d.id === s.currentPage) ?? null);
      return {
        drawings,
        pdfDocs,
        lines: s.lines.filter((l) => l.page !== id),
        symbols: s.symbols.filter((sy) => sy.page !== id),
        transitions: s.transitions.filter((t) => t.page !== id),
        branches: s.branches.filter((b) => b.page !== id),
        bends: s.bends.filter((b) => b.page !== id),
        annotations: s.annotations.filter((a) => a.page !== id),
        tags: s.tags.filter((t) => t.page !== id),
        clamps: s.clamps.filter((c) => c.page !== id),
        caps: s.caps.filter((c) => c.page !== id),
        measurements: s.measurements.filter((m) => m.page !== id),
        numPages: drawings.length,
        currentPage: nextActive ? nextActive.id : 1,
        pdfDoc: nextActive ? (pdfDocs[nextActive.pdfId] ?? null) : null,
        fileName: nextActive ? nextActive.name : null,
        scale: nextActive ? nextActive.scale : initialScale,
        selectedId: null,
        selectedKind: null,
        multiSelection: new Set<string>(),
      };
    });
    return orphanedPdfId;
  },

  setError: (msg) => set({ isLoading: false, error: msg }),

  setPageImage: (canvas, w, h) => set({ pageImage: canvas, pageWidth: w, pageHeight: h }),

  rescanAutoScale: async () => {
    const { drawings, currentPage, pdfDoc } = get();
    if (!pdfDoc) return;
    const active = drawings.find((d) => d.id === currentPage);
    set({ isScanning: true });
    try {
      const detected = await detectScaleFromPdf(pdfDoc, 25, active?.pdfPage);
      set({ autoDetected: detected, isScanning: false });
    } catch {
      set({ isScanning: false });
    }
  },

  setPage: (n) => {
    const { drawings } = get();
    const drawing = drawings.find((d) => d.id === n);
    if (!drawing) return;
    set((s) => ({
      currentPage: drawing.id,
      pdfDoc: s.pdfDocs[drawing.pdfId] ?? null,
      fileName: drawing.name,
      scale: drawing.scale,
      selectedId: null,
      selectedKind: null,
      multiSelection: new Set<string>(),
    }));
  },

  setScale: (newScale) =>
    set((s) => ({
      scale: newScale,
      // Målestokk er PER TEGNING – skriv tilbake til den aktive tegningen, ellers
      // ville et sidebytte hentet den gamle verdien tilbake fra `drawings`.
      drawings: s.drawings.map((d) => (d.id === s.currentPage ? { ...d, scale: newScale } : d)),
    })),
  openScaleDialog: (tab) => set({ scaleDialogOpen: true, scaleDialogTab: tab }),
  closeScaleDialog: () =>
    set({ scaleDialogOpen: false, calibrationDistancePx: null, tool: 'select' }),
  setCalibrationDistance: (px) =>
    set({ calibrationDistancePx: px, scaleDialogOpen: true, scaleDialogTab: 'calibrate' }),

  setTool: (t) => {
    // Flytt/Kopier/Del jobber PÅ det gjeldende utvalget – å nullstille det her ville
    // gjort verktøyene ubrukelige. Alle andre verktøy nullstiller utvalget som før.
    if (t === 'move' || t === 'copy' || t === 'split') {
      set({ tool: t });
      return;
    }
    set({ tool: t, selectedId: null, selectedKind: null });
  },
  select: (id, kind) => set({ selectedId: id, selectedKind: kind }),
  clearSelection: () => set({ selectedId: null, selectedKind: null }),

  setLineSelection: (subId, material, dimension) =>
    set((s) => {
      const lineConfig = { ...s.lineConfig, [subId]: { material, dimension } };
      const recentLineTypes = pushRecentLineType(s.recentLineTypes, { subId, material, dimension });
      // Lagres globalt slik at valget følger med til NESTE tilbud. Et lagret
      // tilbuds eget snapshot legger seg fortsatt oppå ved åpning.
      persistSettings(s, { lineConfig, recentLineTypes });
      return {
        lineConfig,
        recentLineTypes,
        tool: `line:${subId}`,
        selectedId: null,
        selectedKind: null,
      };
    }),

  updateLineConfigDimension: (subId, dimension) =>
    set((s) => {
      const sub = SUBCATEGORIES[subId];
      const material = s.lineConfig[subId]?.material ?? sub.materials[0];
      const lineConfig = { ...s.lineConfig, [subId]: { material, dimension } };
      const recentLineTypes = pushRecentLineType(s.recentLineTypes, { subId, material, dimension });
      persistSettings(s, { lineConfig, recentLineTypes });
      return { lineConfig, recentLineTypes };
    }),

  addLine: (subId, points, material, dimension, systemId) => {
    recordHistory();
    const sub = SUBCATEGORIES[subId];
    const cfg = get().lineConfig[subId];
    const line: LineEntity = {
      id: nextId('line'),
      page: get().currentPage,
      subId,
      material: material ?? cfg?.material ?? sub.materials[0],
      dimension: dimension ?? cfg?.dimension ?? sub.dimensions[0],
      points,
      systemId,
    };
    set((s) => ({ lines: [...s.lines, line], selectedId: line.id, selectedKind: 'line' }));
  },

  addLineRun: (subId, points, material, dimension, systemId, anchor, startAnchorSymbolId) => {
    if (points.length < 4) return;
    recordHistory();
    const sub = SUBCATEGORIES[subId];
    const cfg = get().lineConfig[subId];
    const finalMaterial = material ?? cfg?.material ?? sub.materials[0];
    const finalDimension = dimension ?? cfg?.dimension ?? sub.dimensions[0];
    const page = get().currentPage;

    const newLines: LineEntity[] = [];
    for (let i = 0; i + 3 < points.length; i += 2) {
      newLines.push({
        id: nextId('line'),
        page,
        subId,
        material: finalMaterial,
        dimension: finalDimension,
        points: [points[i], points[i + 1], points[i + 2], points[i + 3]],
        systemId,
        ...(i === 0 && startAnchorSymbolId ? { anchorSymbolId: startAnchorSymbolId, anchorEnd: 'start' as const } : {}),
      });
    }
    // `anchor` (forrige punkt på røret man fortsetter fra) tas kun med i selve
    // bend-beregningen – ikke i newLines over – slik at skjøtepunktet også kan få
    // en bend-markør uten at det gamle segmentet dupliseres som en ny linje.
    const bendSourcePoints = anchor ? [anchor.x, anchor.y, ...points] : points;
    const newBends: BendEntity[] = polylineBendAngles(bendSourcePoints).map((b) => ({
      id: nextId('bend'),
      page,
      subId,
      material: finalMaterial,
      dimension: finalDimension,
      x: b.x,
      y: b.y,
      angleDeg: classifyBendAngle(b.angleDeg),
    }));
    // Auto-klammer/gjengestag: sett inn klammer-markører jevnt fordelt langs hvert nye
    // segment (kun nye linjer – berører ikke allerede tegnede rør/kanaler), når
    // innstillingen er slått på og målestokk er satt (avstanden er oppgitt i mm).
    const clampState = get();
    const kind = categoryOf(subId)?.kind;
    const newClamps: ClampEntity[] = [];
    if (clampState.autoInsertClamps && kind && clampState.scale.metersPerPixel) {
      const spacingPx = mmToPx(clampState.clampSpacing[kind], clampState.scale.metersPerPixel);
      if (spacingPx > 0) {
        for (const line of newLines) {
          const [x0, y0, x1, y1] = line.points;
          const segDx = x1 - x0;
          const segDy = y1 - y0;
          const lengthPx = Math.hypot(segDx, segDy);
          const angleDeg = (Math.atan2(segDy, segDx) * 180) / Math.PI;
          const count = Math.floor(lengthPx / spacingPx);
          for (let k = 1; k <= count; k++) {
            const t = (k * spacingPx) / lengthPx;
            newClamps.push({
              id: nextId('clamp'),
              page,
              lineId: line.id,
              x: x0 + segDx * t,
              y: y0 + segDy * t,
              angleDeg,
              dimension: finalDimension,
              rodDiameter: clampState.clampRodDiameter,
              rodLengthMm: clampState.clampRodLengthMm,
            });
          }
        }
      }
    }

    const lastLine = newLines[newLines.length - 1];
    set((s) => ({
      lines: [...s.lines, ...newLines],
      bends: [...s.bends, ...newBends],
      clamps: [...s.clamps, ...newClamps],
      selectedId: lastLine?.id ?? null,
      selectedKind: lastLine ? 'line' : null,
    }));
  },

  splitLineAt: (id, x, y, selectHalf = 'none') => {
    const line = get().lines.find((l) => l.id === id);
    if (!line) return;
    // Bruk closestPointOnPolyline i stedet for å anta et rett 2-punkts segment: da
    // fungerer delingen også på eldre fler-punkts linjer (den gamle koden kastet
    // stille alle punkter etter de fire første).
    const cp = closestPointOnPolyline(line.points, { x, y });
    if (!cp) return;
    const n = line.points.length;
    const eps = 0.5;
    const atVertex = (i: number) => Math.abs(x - line.points[i]) < eps && Math.abs(y - line.points[i + 1]) < eps;
    if (atVertex(0) || atVertex(n - 2)) return; // ville gitt en null-lang halvdel
    recordHistory();

    const cut = cp.segIndex * 2;
    const aPoints = [...line.points.slice(0, cut + 2), x, y];
    const bPoints = [x, y, ...line.points.slice(cut + 2)];
    const a: LineEntity = { ...line, id: nextId('line'), points: aPoints };
    const b: LineEntity = { ...line, id: nextId('line'), points: bPoints };

    // Hvilken halvdel ligger nærmest en markør? Uten dette ble tagger/klammer/montert
    // utstyr liggende igjen med en lineId som ikke lenger finnes (den gamle koden delte
    // aldri opp referansene) – klammeret havnet da i mengdelisten uten gyldig
    // underkategori/materiale, og taggen forsvant fra lerretet.
    const halfFor = (px: number, py: number): string =>
      (closestPointOnPolyline(aPoints, { x: px, y: py })?.distance ?? Infinity) <=
      (closestPointOnPolyline(bPoints, { x: px, y: py })?.distance ?? Infinity)
        ? a.id
        : b.id;

    set((s) => {
      const lines = [...s.lines.filter((l) => l.id !== id), a, b];
      // C5: stort sett en no-op (a og b er identiske i subId/materiale/dimensjon og
      // perfekt kollineære ved kuttet, så ingen bend/overgang skal oppstå der) – men gjør
      // knuten konsistent hvis kuttpunktet tilfeldigvis også er et eksisterende punkt for
      // en ANNEN linje (sjelden, men da skal den knuten reklassifiseres som alle andre).
      const reconciled = reconcileInPatch(
        { lines, bends: s.bends, transitions: s.transitions, branches: s.branches, currentPage: s.currentPage, scale: s.scale },
        [{ x, y }],
      );
      return {
        lines,
        bends: reconciled.bends,
        transitions: reconciled.transitions,
        branches: reconciled.branches,
        tags: s.tags.map((t) => (t.lineId === id ? { ...t, lineId: halfFor(t.x, t.y) } : t)),
        clamps: s.clamps.map((c) => (c.lineId === id ? { ...c, lineId: halfFor(c.x, c.y) } : c)),
        symbols: s.symbols.map((sy) =>
          sy.mountedLineId === id ? { ...sy, mountedLineId: halfFor(sy.x, sy.y) } : sy,
        ),
        selectedId: selectHalf === 'a' ? a.id : selectHalf === 'b' ? b.id : null,
        selectedKind: selectHalf === 'none' ? null : 'line',
        // Den gamle id-en kan ligge i flervalget – ville ellers blitt en død id der.
        multiSelection: new Set<string>(),
      };
    });
  },

  updateLinePoints: (id, points) => {
    recordHistory();
    set((s) => ({ lines: s.lines.map((l) => (l.id === id ? { ...l, points } : l)) }));
  },

  moveLineVertex: (lineId, vertexIndex, x, y, opts) => {
    recordHistory();
    set((s) => applyVertexMove(s, lineId, vertexIndex, x, y, opts));
  },

  trimLineTo: (lineId, keep, x, y) => {
    recordHistory();
    set((s) => {
      const line = s.lines.find((l) => l.id === lineId && l.page === s.currentPage);
      if (!line) return {};
      const n = line.points.length;
      // Original geometri (FØR kuttet) – trengs for å avgjøre hvilken side av
      // kuttpunktet en gitt markør lå på, siden linjas points allerede endres under.
      const p0 = { x: line.points[0], y: line.points[1] };
      const p1 = { x: line.points[n - 2], y: line.points[n - 1] };

      const pts = line.points.slice();
      if (keep === 'start') {
        pts[n - 2] = x;
        pts[n - 1] = y;
      } else {
        pts[0] = x;
        pts[1] = y;
      }
      const lines = s.lines.map((l) => (l.id === lineId ? { ...l, points: pts } : l));

      const pruned = pruneOrphanFittings(lines, line.page, s.bends, s.transitions, s.branches, s.scale.metersPerPixel);
      // C5: den bevarte enden lander nå på (x,y) – kan være en helt ny skjøt (mot en
      // annen linjes endepunkt: bend/overgang) eller et påstikk (mot en annens kropp).
      // Den forkastede enden trenger IKKE en tilsvarende sjekk – den finnes ikke lenger.
      const reconciled = reconcileInPatch(
        { lines, bends: pruned.bends, transitions: pruned.transitions, branches: pruned.branches, currentPage: s.currentPage, scale: s.scale },
        [{ x, y }],
      );

      const tCut = paramAlongSegment(p0, p1, { x, y });
      const isOnDiscardedStub = (px: number, py: number): boolean => {
        const t = paramAlongSegment(p0, p1, { x: px, y: py });
        return keep === 'start' ? t > tCut : t < tCut;
      };

      return {
        lines,
        bends: reconciled.bends,
        transitions: reconciled.transitions,
        branches: reconciled.branches,
        tags: s.tags.filter((t) => !(t.lineId === lineId && isOnDiscardedStub(t.x, t.y))),
        clamps: s.clamps.filter((c) => !(c.lineId === lineId && isOnDiscardedStub(c.x, c.y))),
        symbols: s.symbols.filter((sy) => !(sy.mountedLineId === lineId && isOnDiscardedStub(sy.x, sy.y))),
      };
    });
  },

  reconcileFittingsAt: (points, opts) => {
    const s = get();
    recordHistory();
    const { bends, transitions, branches, report } = reconcileInPatch(s, points, opts);
    set({ bends, transitions, branches });
    return report;
  },

  updateLineProps: (id, patch) => {
    recordHistory();
    set((s) => {
      const lines = s.lines.map((l) => {
        if (l.id !== id) return l;
        const next = { ...l, ...patch };
        // bytter man underkategori, sørg for gyldig materiale/dimensjon
        if (patch.subId) {
          const sub = SUBCATEGORIES[patch.subId];
          if (!sub.materials.includes(next.material)) next.material = sub.materials[0];
          if (!sub.dimensions.includes(next.dimension)) next.dimension = sub.dimensions[0];
        }
        return next;
      });
      // Endret dimensjon/underkategori kan gjøre at en skjøt til en nabo nå har (eller
      // ikke lenger har) ulik dimensjon – typisk rett etter at «Del»-verktøyet har delt
      // en kanal og man endrer dimensjon på den ene halvdelen. Sett inn/fjern overgangen
      // i skjøten deretter (se syncTransitionsAtJoints).
      if (patch.dimension === undefined && patch.subId === undefined) return { lines };
      return { lines, transitions: syncTransitionsAtJoints(lines, s.transitions, s.currentPage, new Set([id])) };
    });
  },

  addSymbol: (type, x, y, rotation = 0, mountedLineId, systemId) => {
    recordHistory();
    const sym: SymbolEntity = {
      id: nextId('sym'),
      page: get().currentPage,
      type,
      x,
      y,
      rotation,
      props: { ...defaultSymbolProps(type, get().customComponents), ...get().symbolConfig[type] },
      mountedLineId,
      systemId,
    };
    // Smart dimensjon: ta dimensjonen fra røret/kanalen utstyret settes på (når
    // utstyret har et dimensjonsfelt, og er av samme art – kanalutstyr på kanal,
    // rørutstyr på rør).
    if (get().smartSymbolDimension && mountedLineId) {
      const host = get().lines.find((l) => l.id === mountedLineId);
      const def = symbolDefFor(type, get().customComponents);
      const key = def?.fields.find((f) => f.key === 'dimension' || f.key === 'dn')?.key;
      if (host && def && key && categoryOf(host.subId)?.kind === def.kind) {
        sym.props = { ...sym.props, [key]: host.dimension };
      }
    }
    set((s) => ({ symbols: [...s.symbols, sym], selectedId: sym.id, selectedKind: 'symbol' }));
  },

  setSymbolConfig: (type, patch) =>
    set((s) => ({
      symbolConfig: { ...s.symbolConfig, [type]: { ...s.symbolConfig[type], ...patch } },
    })),

  placeSymbolWithGuard: (type, x, y, rotation = 0, mountedLineId, systemId) => {
    if (mountedLineId || get().suppressOffLineWarning) {
      get().addSymbol(type, x, y, rotation, mountedLineId, systemId);
      return;
    }
    set({ pendingOffLineSymbol: { type, x, y, systemId } });
  },

  confirmPendingOffLineSymbol: (suppressFuture) => {
    const pending = get().pendingOffLineSymbol;
    if (!pending) return;
    get().addSymbol(pending.type, pending.x, pending.y, 0, undefined, pending.systemId);
    set({ pendingOffLineSymbol: null });
    if (suppressFuture) {
      set((s) => {
        persistSettings(s, { suppressOffLineWarning: true });
        return { suppressOffLineWarning: true };
      });
    }
  },

  cancelPendingOffLineSymbol: () => set({ pendingOffLineSymbol: null }),

  setShowAirflowArrows: (show) =>
    set((s) => {
      persistSettings(s, { showAirflowArrows: show });
      return { showAirflowArrows: show };
    }),

  setSmartSymbolDimension: (on) => set({ smartSymbolDimension: on }),

  setHideComponentLabels: (hide) =>
    set((s) => {
      persistSettings(s, { hideComponentLabels: hide });
      return { hideComponentLabels: hide };
    }),

  setPdfSnap: (on) =>
    set((s) => {
      persistSettings(s, { pdfSnap: on });
      return { pdfSnap: on };
    }),

  setPdfSnapStatus: (status) => set({ pdfSnapStatus: status }),

  setAreaMeasureMode: (mode) => set({ areaMeasureMode: mode }),

  addCustomSystem: (code) =>
    set((s) => {
      const trimmed = code.trim();
      if (!trimmed || s.customSystems.includes(trimmed)) return s;
      const next = [...s.customSystems, trimmed];
      persistSettings(s, { customSystems: next });
      return { customSystems: next };
    }),

  removeCustomSystem: (code) =>
    set((s) => {
      const next = s.customSystems.filter((c) => c !== code);
      persistSettings(s, { customSystems: next });
      return { customSystems: next };
    }),

  addCustomDimension: (subId, dimension) =>
    set((s) => {
      const trimmed = dimension.trim();
      const existing = s.customDimensions[subId] ?? [];
      if (!trimmed || existing.includes(trimmed) || SUBCATEGORIES[subId]?.dimensions.includes(trimmed)) return s;
      const next = { ...s.customDimensions, [subId]: [...existing, trimmed] };
      persistSettings(s, { customDimensions: next });
      return { customDimensions: next };
    }),

  removeCustomDimension: (subId, dimension) =>
    set((s) => {
      const existing = s.customDimensions[subId] ?? [];
      const next = { ...s.customDimensions, [subId]: existing.filter((d) => d !== dimension) };
      persistSettings(s, { customDimensions: next });
      return { customDimensions: next };
    }),

  setCustomColor: (subId, color) =>
    set((s) => {
      const next = { ...s.customColors, [subId]: color };
      persistSettings(s, { customColors: next });
      return { customColors: next };
    }),

  resetCustomColor: (subId) =>
    set((s) => {
      const next = { ...s.customColors };
      delete next[subId];
      persistSettings(s, { customColors: next });
      return { customColors: next };
    }),

  addCustomComponent: (def) =>
    set((s) => {
      const label = def.label.trim();
      if (!label || s.customComponents.some((c) => c.label.toLowerCase() === label.toLowerCase())) return s;
      const component: CustomComponentDef = { ...def, label, id: nextId('custom') };
      const next = [...s.customComponents, component];
      persistSettings(s, { customComponents: next });
      return { customComponents: next };
    }),

  removeCustomComponent: (id) =>
    set((s) => {
      const next = s.customComponents.filter((c) => c.id !== id);
      persistSettings(s, { customComponents: next });
      return { customComponents: next };
    }),

  addAnnotation: (type, x, y, extra) => {
    recordHistory();
    const cfg = get().annotationConfig[type];
    let note: AnnotationEntity = {
      id: nextId('note'),
      page: get().currentPage,
      type,
      x,
      y,
      rotation: 0,
      color: cfg.color,
    };
    if (type === 'text') {
      note = { ...note, text: extra?.text ?? 'Tekst', fontSize: cfg.fontSize };
    } else if (type === 'textbox') {
      note = {
        ...note,
        text: extra?.text ?? 'Tekst',
        fontSize: cfg.fontSize,
        width: extra?.width ?? 160,
        height: extra?.height ?? 60,
      };
    } else if (type === 'callout') {
      // Klikkpunktet er lederens mål-anker; selve meldingsboksen plasseres med en
      // standard-forskyvning (samme mønster som TagEntity), og kan dras videre av bruker.
      note = {
        ...note,
        x: x + 40,
        y: y - 40,
        anchorX: x,
        anchorY: y,
        text: extra?.text ?? 'Melding',
        fontSize: cfg.fontSize,
        width: extra?.width ?? 160,
        height: extra?.height ?? 60,
      };
    } else if (type === 'cloud' || type === 'rect' || type === 'ellipse') {
      note = {
        ...note,
        width: extra?.width ?? 160,
        height: extra?.height ?? 100,
        strokeWidth: cfg.strokeWidth,
        fill: extra?.fill,
      };
    } else if (type === 'highlight') {
      note = {
        ...note,
        width: extra?.width ?? 160,
        height: extra?.height ?? 60,
        opacity: cfg.opacity,
      };
    } else if (type === 'line' || type === 'arrow' || type === 'polygon') {
      // Punkt-baserte former lagrer geometrien i `points` (absolutte bildekoordinater,
      // samme mønster som MeasurementEntity) – x/y på selve entiteten er derfor 0.
      note = {
        ...note,
        x: 0,
        y: 0,
        points: extra?.points ?? (type === 'polygon' ? [] : [x, y, x, y]),
        strokeWidth: cfg.strokeWidth,
        fill: extra?.fill,
        lineStyle: cfg.lineStyle,
      };
    }
    note = { ...note, ...extra };
    set((s) => ({ annotations: [...s.annotations, note], selectedId: note.id, selectedKind: 'annotation' }));
  },

  updateAnnotation: (id, patch) => {
    recordHistory();
    set((s) => ({ annotations: s.annotations.map((a) => (a.id === id ? { ...a, ...patch } : a)) }));
  },

  setAnnotationConfig: (type, patch) =>
    set((s) => ({
      annotationConfig: { ...s.annotationConfig, [type]: { ...s.annotationConfig[type], ...patch } },
    })),

  updateSymbol: (id, patch) => {
    recordHistory();
    set((s) => ({
      symbols: s.symbols.map((sy) => {
        if (sy.id !== id) return sy;
        const { props, ...rest } = patch;
        const nextProps = props ? { ...sy.props, ...props } : sy.props;
        return { ...sy, ...rest, props: nextProps as Record<string, string | number> };
      }),
    }));
  },

  setHoveredSymbol: (id) => set({ hoveredSymbolId: id }),

  addTransition: (subId, material, fromDimension, toDimension, x, y) => {
    recordHistory();
    const transition: TransitionEntity = {
      id: nextId('trans'),
      page: get().currentPage,
      subId,
      material,
      fromDimension,
      toDimension,
      x,
      y,
    };
    set((s) => ({ transitions: [...s.transitions, transition] }));
  },

  addBranch: (subId, material, dimension, branchDimension, fittingType, x, y, angleDeg) => {
    recordHistory();
    const branch: BranchEntity = {
      id: nextId('branch'),
      page: get().currentPage,
      subId,
      material,
      dimension,
      branchDimension,
      fittingType,
      x,
      y,
      angleDeg,
    };
    set((s) => ({ branches: [...s.branches, branch] }));
  },

  updateBranch: (id, patch) => {
    recordHistory();
    set((s) => ({ branches: s.branches.map((b) => (b.id === id ? { ...b, ...patch } : b)) }));
  },

  addTag: (lineId, x, y) => {
    recordHistory();
    const tag: TagEntity = {
      id: nextId('tag'),
      page: get().currentPage,
      lineId,
      x,
      y,
      // Standard-forskyvning for tag-boksen, slik at den ikke havner rett oppå
      // leaderlinjens ankerpunkt – brukeren kan dra den videre selv.
      labelX: x + 40,
      labelY: y - 40,
    };
    set((s) => ({ tags: [...s.tags, tag], selectedId: tag.id, selectedKind: 'tag' }));
  },

  updateTagLabel: (id, labelX, labelY) => {
    recordHistory();
    set((s) => ({ tags: s.tags.map((t) => (t.id === id ? { ...t, labelX, labelY } : t)) }));
  },

  nudgeTag: (id, dx, dy, recordAsNewStep) => {
    if (recordAsNewStep) recordHistory();
    set((s) => ({
      tags: s.tags.map((t) => (t.id === id ? { ...t, labelX: t.labelX + dx, labelY: t.labelY + dy } : t)),
    }));
  },

  addClamp: (lineId, x, y, angleDeg, dimension) => {
    recordHistory();
    const s0 = get();
    const clamp: ClampEntity = {
      id: nextId('clamp'),
      page: s0.currentPage,
      lineId,
      x,
      y,
      angleDeg,
      dimension,
      rodDiameter: s0.clampRodDiameter,
      rodLengthMm: s0.clampRodLengthMm,
    };
    set((s) => ({ clamps: [...s.clamps, clamp], selectedId: clamp.id, selectedKind: 'clamp' }));
  },

  updateClampPosition: (id, x, y) => {
    recordHistory();
    set((s) => ({ clamps: s.clamps.map((c) => (c.id === id ? { ...c, x, y } : c)) }));
  },

  nudgeClamp: (id, dx, dy, recordAsNewStep) => {
    if (recordAsNewStep) recordHistory();
    set((s) => ({
      clamps: s.clamps.map((c) => (c.id === id ? { ...c, x: c.x + dx, y: c.y + dy } : c)),
    }));
  },

  addCap: (lineId, fromStart) => {
    const s0 = get();
    if (s0.caps.some((c) => c.lineId === lineId && c.fromStart === fromStart)) return;
    recordHistory();
    const cap: DuctCapEntity = {
      id: nextId('cap'),
      page: s0.currentPage,
      lineId,
      fromStart,
    };
    set((s) => ({ caps: [...s.caps, cap], selectedId: cap.id, selectedKind: 'cap' }));
  },

  addMeasurement: (type, points) => {
    recordHistory();
    const measurement: MeasurementEntity = {
      id: nextId('measure'),
      page: get().currentPage,
      type,
      points,
    };
    set((s) => ({
      measurements: [...s.measurements, measurement],
      selectedId: measurement.id,
      selectedKind: 'measurement',
    }));
  },

  setPendingBranchChoice: (choice) => set({ pendingBranchChoice: choice }),
  setCanvasMenu: (menu) => set({ canvasMenu: menu }),

  resolvePendingBranchChoice: (fittingType) => {
    const choice = get().pendingBranchChoice;
    if (!choice) return;
    if (choice.editId) {
      // Dobbeltklikk på en EKSISTERENDE avgreining – bytt type i stedet for å
      // opprette en ny.
      get().updateBranch(choice.editId, { fittingType });
    } else {
      get().addBranch(
        choice.mainSubId,
        choice.mainMaterial,
        choice.mainDimension,
        choice.branchDimension,
        fittingType,
        choice.x,
        choice.y,
        choice.angleDeg,
      );
    }
    set({ pendingBranchChoice: null });
  },

  setStandardLength: (kind, mm) =>
    set((s) => {
      const next = { ...s.standardLengths, [kind]: mm };
      persistSettings(s, { pipe: next.pipe, duct: next.duct });
      return { standardLengths: next };
    }),

  setAutoInsertClamps: (on) =>
    set((s) => {
      persistSettings(s, { autoInsertClamps: on });
      return { autoInsertClamps: on };
    }),

  setClampSpacing: (kind, mm) =>
    set((s) => {
      const next = { ...s.clampSpacing, [kind]: mm };
      persistSettings(s, { clampSpacing: next });
      return { clampSpacing: next };
    }),

  setClampRodDiameter: (mm) =>
    set((s) => {
      persistSettings(s, { clampRodDiameter: mm });
      return { clampRodDiameter: mm };
    }),

  setClampRodLengthMm: (mm) =>
    set((s) => {
      persistSettings(s, { clampRodLengthMm: mm });
      return { clampRodLengthMm: mm };
    }),

  updateClampProps: (id, patch) => {
    recordHistory();
    set((s) => ({ clamps: s.clamps.map((c) => (c.id === id ? { ...c, ...patch } : c)) }));
  },

  setQuantityGroupBy: (v) =>
    set((s) => {
      persistSettings(s, { quantityGroupBy: v });
      return { quantityGroupBy: v };
    }),
  setQuantitySortBy: (v) =>
    set((s) => {
      persistSettings(s, { quantitySortBy: v });
      return { quantitySortBy: v };
    }),
  setQuantitySortDir: (v) =>
    set((s) => {
      persistSettings(s, { quantitySortDir: v });
      return { quantitySortDir: v };
    }),

  setPipeRenderStyle: (style) =>
    set((s) => {
      persistSettings(s, { pipeRenderStyle: style });
      return { pipeRenderStyle: style };
    }),

  setTheme: (theme) =>
    set((s) => {
      persistSettings(s, { theme });
      return { theme };
    }),
  openSettingsDialog: () => set({ settingsDialogOpen: true }),
  closeSettingsDialog: () => set({ settingsDialogOpen: false }),
  openPdfAnalysisDialog: () => set({ pdfAnalysisDialogOpen: true }),
  closePdfAnalysisDialog: () => set({ pdfAnalysisDialogOpen: false }),
  toggleFocusMode: () => set((s) => ({ focusMode: !s.focusMode })),

  deleteSelected: () => {
    const { selectedId, selectedKind } = get();
    if (!selectedId) return;
    recordHistory();
    if (selectedKind === 'line') {
      set((s) => {
        const lines = s.lines.filter((l) => l.id !== selectedId);
        const deletedLine = s.lines.find((l) => l.id === selectedId);
        if (!deletedLine) return { lines };
        const pruned = pruneOrphanFittings(lines, deletedLine.page, s.bends, s.transitions, s.branches, s.scale.metersPerPixel);
        // C5: en 3-arms knute som mister sin ene arm er nå en vanlig 2-arms skjøt (bend/
        // overgang) i stedet for en foreldreløs T som overlevde fordi pruneOrphanFittings
        // alene kun fjerner, aldri REKLASSIFISERER. Sjekk begge den slettede linjas
        // gamle endepunkter.
        const reconciled = reconcileInPatch(
          { lines, bends: pruned.bends, transitions: pruned.transitions, branches: pruned.branches, currentPage: deletedLine.page, scale: s.scale },
          endpointsOf(deletedLine),
        );
        return { lines, bends: reconciled.bends, transitions: reconciled.transitions, branches: reconciled.branches };
      });
    } else if (selectedKind === 'symbol') {
      set((s) => ({ symbols: s.symbols.filter((sy) => sy.id !== selectedId) }));
    } else if (selectedKind === 'branch') {
      set((s) => ({ branches: s.branches.filter((b) => b.id !== selectedId) }));
    } else if (selectedKind === 'transition') {
      set((s) => ({ transitions: s.transitions.filter((t) => t.id !== selectedId) }));
    } else if (selectedKind === 'bend') {
      set((s) => ({ bends: s.bends.filter((b) => b.id !== selectedId) }));
    } else if (selectedKind === 'annotation') {
      set((s) => ({ annotations: s.annotations.filter((a) => a.id !== selectedId) }));
    } else if (selectedKind === 'tag') {
      set((s) => ({ tags: s.tags.filter((t) => t.id !== selectedId) }));
    } else if (selectedKind === 'clamp') {
      set((s) => ({ clamps: s.clamps.filter((c) => c.id !== selectedId) }));
    } else if (selectedKind === 'cap') {
      set((s) => ({ caps: s.caps.filter((c) => c.id !== selectedId) }));
    } else if (selectedKind === 'measurement') {
      set((s) => ({ measurements: s.measurements.filter((m) => m.id !== selectedId) }));
    }
    set({ selectedId: null, selectedKind: null });
  },

  clearAll: () => {
    recordHistory();
    set({
      lines: [],
      symbols: [],
      transitions: [],
      branches: [],
      bends: [],
      annotations: [],
      tags: [],
      clamps: [],
      caps: [],
      measurements: [],
      selectedId: null,
      selectedKind: null,
    });
  },

  beginHistoryBatch: () => {
    recordHistory();
    set({ historyPaused: true });
  },
  endHistoryBatch: () => set({ historyPaused: false }),

  undo: () => {
    const s = get();
    if (s.history.past.length === 0) return;
    const previous = s.history.past[s.history.past.length - 1];
    const current: DrawSnapshot = {
      lines: s.lines,
      symbols: s.symbols,
      transitions: s.transitions,
      branches: s.branches,
      bends: s.bends,
      annotations: s.annotations,
      tags: s.tags,
      clamps: s.clamps,
      caps: s.caps,
      measurements: s.measurements,
      drawings: s.drawings,
    };
    set({
      ...previous,
      // numPages er avledet av drawings.length, ikke selv en del av DrawSnapshot – må
      // holdes i synk manuelt her (currentPage/pdfDoc/fileName/scale er bevisst IKKE
      // en del av angre – de følger den AKTIVE tegningen, ikke selve mengdedataen, og
      // en angret sletting av en tegning trenger ikke nødvendigvis navigere dit).
      numPages: previous.drawings.length,
      history: { past: s.history.past.slice(0, -1), future: [current, ...s.history.future] },
      selectedId: null,
      selectedKind: null,
      multiSelection: new Set<string>(),
    });
  },

  redo: () => {
    const s = get();
    if (s.history.future.length === 0) return;
    const next = s.history.future[0];
    const current: DrawSnapshot = {
      lines: s.lines,
      symbols: s.symbols,
      transitions: s.transitions,
      branches: s.branches,
      bends: s.bends,
      annotations: s.annotations,
      tags: s.tags,
      clamps: s.clamps,
      caps: s.caps,
      measurements: s.measurements,
      drawings: s.drawings,
    };
    set({
      ...next,
      numPages: next.drawings.length,
      history: { past: [...s.history.past, current], future: s.history.future.slice(1) },
      selectedId: null,
      selectedKind: null,
      multiSelection: new Set<string>(),
    });
  },

  setDiscipline: (kind, on) =>
    set((s) => {
      const next = { ...s.disciplines, [kind]: on };
      // Minst ett fag må være på – ellers finnes det ingenting å tegne.
      if (!next.pipe && !next.duct) return {};
      if (on) return { disciplines: next };
      // Står man med et verktøy for faget som skjules (rør-/kanaltype eller utstyr),
      // gå tilbake til Velg, og fjern et utvalg som nå ville vært usynlig.
      const t = s.tool;
      let toolKind: 'pipe' | 'duct' | undefined;
      if (t.startsWith('line:')) toolKind = categoryOf(t.slice('line:'.length))?.kind;
      else if (t.startsWith('symbol:')) toolKind = symbolDefFor(t.slice('symbol:'.length), s.customComponents)?.kind;
      return {
        disciplines: next,
        ...(toolKind === kind ? { tool: 'select' as const } : {}),
        selectedId: null,
        selectedKind: null,
        multiSelection: new Set<string>(),
      };
    }),

  toggleCategoryVisibility: (code) =>
    set((s) => {
      const next = new Set(s.hiddenCategories);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return { hiddenCategories: next };
    }),

  setMultiSelection: (ids) => set({ multiSelection: new Set(ids) }),
  toggleMultiSelect: (id) =>
    set((s) => {
      const next = new Set(s.multiSelection);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { multiSelection: next };
    }),
  clearMultiSelection: () => set({ multiSelection: new Set<string>() }),

  deleteMany: (ids) => {
    if (ids.length === 0) return;
    recordHistory();
    const idSet = new Set(ids);
    set((s) => {
      const lines = s.lines.filter((l) => !idSet.has(l.id));
      const branches = s.branches.filter((b) => !idSet.has(b.id));
      const transitions = s.transitions.filter((t) => !idSet.has(t.id));
      const bends = s.bends.filter((b) => !idSet.has(b.id));
      const deletedLines = s.lines.filter((l) => idSet.has(l.id));
      const pruned =
        deletedLines.length > 0
          ? pruneOrphanFittings(lines, s.currentPage, bends, transitions, branches, s.scale.metersPerPixel)
          : { bends, transitions, branches };
      // C5: samme reklassifisering som deleteSelected, på ALLE de slettede linjenes
      // gamle endepunkter samlet.
      const reconciled =
        deletedLines.length > 0
          ? reconcileInPatch(
              { lines, bends: pruned.bends, transitions: pruned.transitions, branches: pruned.branches, currentPage: s.currentPage, scale: s.scale },
              deletedLines.flatMap((l) => endpointsOf(l)),
            )
          : pruned;
      return {
        lines,
        symbols: s.symbols.filter((sy) => !idSet.has(sy.id)),
        bends: reconciled.bends,
        transitions: reconciled.transitions,
        branches: reconciled.branches,
        annotations: s.annotations.filter((a) => !idSet.has(a.id)),
        tags: s.tags.filter((t) => !idSet.has(t.id)),
        clamps: s.clamps.filter((c) => !idSet.has(c.id)),
        caps: s.caps.filter((c) => !idSet.has(c.id)),
        measurements: s.measurements.filter((m) => !idSet.has(m.id)),
        multiSelection: new Set<string>(),
      };
    });
  },

  duplicateSelection: (dx, dy) => {
    const s = get();
    const ids = new Set(s.multiSelection);
    if (s.selectedId) ids.add(s.selectedId);
    if (ids.size === 0) return;
    // Sidefilter: multiSelection tømmes ikke automatisk ved sidebytte i alle
    // tilfeller, så et gammelt utvalg fra en annen side skal ikke kopieres inn her.
    const onPage = <T extends { id: string; page: number }>(arr: T[]) =>
      arr.filter((e) => ids.has(e.id) && e.page === s.currentPage);

    const srcLines = onPage(s.lines);
    const srcSymbols = onPage(s.symbols);
    const srcBends = onPage(s.bends);
    const srcTransitions = onPage(s.transitions);
    const srcBranches = onPage(s.branches);
    const srcAnnotations = onPage(s.annotations);
    const srcTags = onPage(s.tags);
    const srcClamps = onPage(s.clamps);
    const srcMeasurements = onPage(s.measurements);
    const total =
      srcLines.length +
      srcSymbols.length +
      srcBends.length +
      srcTransitions.length +
      srcBranches.length +
      srcAnnotations.length +
      srcTags.length +
      srcClamps.length +
      srcMeasurements.length;
    if (total === 0) return;
    recordHistory();

    const shift = (pts: number[]) => pts.map((v, i) => (i % 2 === 0 ? v + dx : v + dy));

    // Linjene klones FØRST, slik at gammel→ny-id-kartet finnes når tagger/klammer/
    // montert utstyr klones og skal peke på sin egen kopi i stedet for originalen.
    const lineIdMap = new Map<string, string>();
    const newLines: LineEntity[] = srcLines.map((l) => {
      const copy = { ...l, id: nextId('line'), points: shift(l.points) };
      lineIdMap.set(l.id, copy.id);
      return copy;
    });
    // Ble ikke vertslinjen kopiert med (man kopierte f.eks. bare et klammer), beholder
    // kopien referansen til ORIGINALEN – den er fortsatt gyldig (ingen død id), og
    // «enda et klammer/en tag på samme kanal» er en helt legitim kopi.
    const remapLine = (lineId: string) => lineIdMap.get(lineId) ?? lineId;

    const newSymbols: SymbolEntity[] = srcSymbols.map((sy) => ({
      ...sy,
      id: nextId('sym'),
      x: sy.x + dx,
      y: sy.y + dy,
      props: { ...sy.props }, // egen props-bag – ikke delt med originalen
      mountedLineId: sy.mountedLineId ? remapLine(sy.mountedLineId) : sy.mountedLineId,
    }));
    const newBends: BendEntity[] = srcBends.map((b) => ({ ...b, id: nextId('bend'), x: b.x + dx, y: b.y + dy }));
    const newTransitions: TransitionEntity[] = srcTransitions.map((t) => ({
      ...t,
      id: nextId('trans'),
      x: t.x + dx,
      y: t.y + dy,
    }));
    const newBranches: BranchEntity[] = srcBranches.map((b) => ({
      ...b,
      id: nextId('branch'),
      x: b.x + dx,
      y: b.y + dy,
    }));
    const newTags: TagEntity[] = srcTags.map((t) => ({
      ...t,
      id: nextId('tag'),
      lineId: remapLine(t.lineId),
      x: t.x + dx,
      y: t.y + dy,
      labelX: t.labelX + dx,
      labelY: t.labelY + dy,
    }));
    const newClamps: ClampEntity[] = srcClamps.map((c) => ({
      ...c,
      id: nextId('clamp'),
      lineId: remapLine(c.lineId),
      x: c.x + dx,
      y: c.y + dy,
    }));
    const newAnnotations: AnnotationEntity[] = srcAnnotations.map((a) => ({
      ...a,
      id: nextId('note'),
      x: a.x + dx,
      y: a.y + dy,
      anchorX: a.anchorX != null ? a.anchorX + dx : undefined,
      anchorY: a.anchorY != null ? a.anchorY + dy : undefined,
      points: a.points ? shift(a.points) : undefined,
    }));
    const newMeasurements: MeasurementEntity[] = srcMeasurements.map((m) => ({
      ...m,
      id: nextId('measure'),
      points: shift(m.points),
    }));

    const created: { id: string; kind: Exclude<SelectedKind, null> }[] = [
      ...newLines.map((e) => ({ id: e.id, kind: 'line' as const })),
      ...newSymbols.map((e) => ({ id: e.id, kind: 'symbol' as const })),
      ...newBends.map((e) => ({ id: e.id, kind: 'bend' as const })),
      ...newTransitions.map((e) => ({ id: e.id, kind: 'transition' as const })),
      ...newBranches.map((e) => ({ id: e.id, kind: 'branch' as const })),
      ...newAnnotations.map((e) => ({ id: e.id, kind: 'annotation' as const })),
      ...newTags.map((e) => ({ id: e.id, kind: 'tag' as const })),
      ...newClamps.map((e) => ({ id: e.id, kind: 'clamp' as const })),
      ...newMeasurements.map((e) => ({ id: e.id, kind: 'measurement' as const })),
    ];
    const single = created.length === 1 ? created[0] : null;

    set((st) => ({
      lines: [...st.lines, ...newLines],
      symbols: [...st.symbols, ...newSymbols],
      bends: [...st.bends, ...newBends],
      transitions: [...st.transitions, ...newTransitions],
      branches: [...st.branches, ...newBranches],
      annotations: [...st.annotations, ...newAnnotations],
      tags: [...st.tags, ...newTags],
      clamps: [...st.clamps, ...newClamps],
      measurements: [...st.measurements, ...newMeasurements],
      // Kopiene blir det nye utvalget: en ny kopi-operasjon gjentar dermed
      // forskyvningen videre, og egenskapspanelet redigerer kopien, ikke originalen.
      multiSelection: single ? new Set<string>() : new Set(created.map((c) => c.id)),
      selectedId: single ? single.id : null,
      selectedKind: single ? single.kind : null,
    }));
  },

  updateManyLineProps: (ids, patch) => {
    if (ids.length === 0) return;
    recordHistory();
    const idSet = new Set(ids);
    set((s) => {
      const lines = s.lines.map((l) => {
        if (!idSet.has(l.id)) return l;
        const next = { ...l, ...patch };
        if (patch.subId) {
          const sub = SUBCATEGORIES[patch.subId];
          if (!sub.materials.includes(next.material)) next.material = sub.materials[0];
          if (!sub.dimensions.includes(next.dimension)) next.dimension = sub.dimensions[0];
        }
        return next;
      });
      if (patch.dimension === undefined && patch.subId === undefined) return { lines };
      return { lines, transitions: syncTransitionsAtJoints(lines, s.transitions, s.currentPage, idSet) };
    });
  },

  // nudgeSelected/moveSingleLine/moveSelection er nå alle tynne skall over
  // planMove/applyMovePlan (definert øverst i filen), slik at piltastene og
  // Flytt-verktøyet garantert bruker nøyaktig samme utregning.
  nudgeSelected: (dx, dy, recordAsNewStep) => {
    const s = get();
    // Speiler den historiske semantikken til nudgeSelected: kun linjer sås inn (ikke
    // frittstående symboler/tagger/klammer), selv om et flervalg skulle inneholde slikt.
    const lineIds = new Set(
      s.multiSelection.size > 0
        ? Array.from(s.multiSelection).filter((id) => s.lines.some((l) => l.id === id))
        : s.selectedKind === 'line' && s.selectedId
          ? [s.selectedId]
          : [],
    );
    const plan = planMove({ ...s, multiSelection: lineIds, selectedId: null }, { forceRigid: true });
    if (!plan) return;
    if (recordAsNewStep) recordHistory();
    set(applyMovePlan(s, plan, dx, dy));
  },

  moveSingleLine: (lineId, dx, dy, recordAsNewStep) => {
    const s = get();
    if (!s.lines.some((l) => l.id === lineId && l.page === s.currentPage)) return;
    if (recordAsNewStep) recordHistory();
    set(applyMovePlan(s, { mode: 'single', lineId, lineIds: new Set([lineId]), bendIds: new Set(), transitionIds: new Set(), branchIds: new Set(), tagIds: new Set(), symbolIds: new Set(), clampIds: new Set(), annotationIds: new Set(), measurementIds: new Set() }, dx, dy));
  },

  moveSelection: (dx, dy, recordAsNewStep = true) => {
    const s = get();
    // Nøyaktig ett utstyr valgt: egen semantikk (se applySymbolMove) – montert utstyr
    // glir langs kanalen sin, og kanalender som er ankret i utstyret følger med.
    if (s.selectedKind === 'symbol' && s.selectedId && s.multiSelection.size === 0) {
      const patch = applySymbolMove(s, s.selectedId, dx, dy);
      if (!patch) return;
      if (recordAsNewStep) {
        recordHistory();
        // Enkeltsteg (musedrag/Flytt): avstem bend/avgreining med én gang. Piltast-
        // serier sender recordAsNewStep=false og avstemmes ved keyup i stedet.
        const changed = new Set(patch.lines.filter((l, i) => l !== s.lines[i]).map((l) => l.id));
        if (changed.size > 0) {
          const r = reconcileInPatch(
            { ...patch, currentPage: s.currentPage, scale: s.scale },
            changedPoints(s.lines, patch.lines, changed),
          );
          set({ ...patch, bends: r.bends, transitions: r.transitions, branches: r.branches });
          return;
        }
      }
      set(patch);
      return;
    }
    const plan = planMove(s);
    if (!plan) return;
    if (recordAsNewStep) recordHistory();
    set(applyMovePlan(s, plan, dx, dy));
  },

  setView: (v) => set({ view: v }),
  setStageSize: (size) => set({ stageSize: size }),
  zoomBy: (factor) =>
    set((s) => {
      const newScale = clampScale(s.view.scale * factor);
      // Zoom rundt midten av det synlige lerretet (ikke origo), slik at tegningen
      // ikke hopper mot øvre venstre hjørne når man klikker +/- gjentatte ganger.
      const cx = s.stageSize.width / 2;
      const cy = s.stageSize.height / 2;
      const worldX = (cx - s.view.x) / s.view.scale;
      const worldY = (cy - s.view.y) / s.view.scale;
      return {
        view: {
          scale: newScale,
          x: cx - worldX * newScale,
          y: cy - worldY * newScale,
        },
      };
    }),
  requestFit: () => set((s) => ({ fitSignal: s.fitSignal + 1 })),
  setPrintSections: (sections) => set({ printSections: sections }),

  exportSnapshot: () => {
    const s = get();
    return {
      lines: s.lines,
      symbols: s.symbols,
      transitions: s.transitions,
      branches: s.branches,
      bends: s.bends,
      annotations: s.annotations,
      tags: s.tags,
      clamps: s.clamps,
      caps: s.caps,
      measurements: s.measurements,
      scale: s.scale,
      lineConfig: s.lineConfig,
      symbolConfig: s.symbolConfig,
      fileName: s.fileName,
      numPages: s.numPages,
      currentPage: s.currentPage,
      drawings: s.drawings,
      disciplines: s.disciplines,
    };
  },

  importSnapshot: (snapshot) => {
    if (!snapshot) {
      set({
        lines: [],
        symbols: [],
        transitions: [],
        branches: [],
        bends: [],
        annotations: [],
        tags: [],
        clamps: [],
        caps: [],
        measurements: [],
        scale: initialScale,
        autoDetected: null,
        // Nytt/tomt tilbud arver de globale standardvalgene i stedet for å
        // starte blankt – ellers må brukeren gjennom typevalget på nytt hver gang.
        lineConfig: loadSettings().lineConfig,
        symbolConfig: {},
        drawings: [],
        pdfDocs: {},
        pdfDoc: null,
        fileName: null,
        numPages: 0,
        currentPage: 1,
        multiSelection: new Set<string>(),
        disciplines: ALL_DISCIPLINES,
        history: { past: [], future: [] },
      });
      return;
    }
    // Rørkatalog-oppgraderingen fjernet noen underkategori-id-er (f.eks. «32.hoved» ble
    // «32.tur») – migrer subId på alt som bærer en, FØR noe slås opp i SUBCATEGORIES,
    // slik at allerede lagrede tilbud fortsatt viser gyldige rør (ventilasjon/36-serien
    // er urørt av oppgraderingen, migrateSubId er identitet for dem).
    const migratedLineConfig = Object.fromEntries(
      Object.entries(snapshot.lineConfig ?? {}).map(([id, v]) => [migrateSubId(id), v]),
    );
    // Flere-tegninger-migrering: et tilbud lagret FØR denne støtten har ingen
    // `drawings` – bygg én tegning per gammel PDF-side (se migrateDrawings). PdfDoc-
    // objektene selv lastes asynkront rett etter (TilbudEditor → attachPdfDocs); her
    // settes kun selve tegningslisten + hvilken er aktiv.
    const drawings = migrateDrawings(snapshot);
    const activeDrawing = drawings.find((d) => d.id === snapshot.currentPage) ?? drawings[0] ?? null;
    set({
      lines: snapshot.lines.map((l) => ({ ...l, subId: migrateSubId(l.subId) })),
      symbols: snapshot.symbols,
      transitions: (snapshot.transitions ?? []).map((t) => ({ ...t, subId: migrateSubId(t.subId) })),
      branches: (snapshot.branches ?? []).map((b) => ({ ...b, subId: migrateSubId(b.subId) })),
      bends: (snapshot.bends ?? []).map((b) => ({ ...b, subId: migrateSubId(b.subId) })),
      annotations: snapshot.annotations ?? [],
      tags: snapshot.tags ?? [],
      clamps: snapshot.clamps ?? [],
      caps: snapshot.caps ?? [],
      measurements: snapshot.measurements ?? [],
      scale: activeDrawing?.scale ?? snapshot.scale,
      // Globale standarder som bunn, tilbudets egne valg oppå – tegningens
      // egne valg er mer spesifikke enn dine generelle vaner.
      lineConfig: { ...loadSettings().lineConfig, ...migratedLineConfig },
      symbolConfig: snapshot.symbolConfig ?? {},
      drawings,
      pdfDocs: {},
      pdfDoc: null,
      fileName: activeDrawing?.name ?? null,
      numPages: drawings.length,
      currentPage: activeDrawing?.id ?? 1,
      multiSelection: new Set<string>(),
      disciplines:
        snapshot.disciplines && (snapshot.disciplines.pipe || snapshot.disciplines.duct)
          ? { pipe: !!snapshot.disciplines.pipe, duct: !!snapshot.disciplines.duct }
          : ALL_DISCIPLINES,
      history: { past: [], future: [] },
    });
  },

  resetWorkspace: () =>
    set({
      drawings: [],
      pdfDocs: {},
      pdfDoc: null,
      fileName: null,
      numPages: 0,
      currentPage: 1,
      pageImage: null,
      pageWidth: 0,
      pageHeight: 0,
      isLoading: false,
      error: null,
      scale: initialScale,
      autoDetected: null,
      isScanning: false,
      lines: [],
      symbols: [],
      transitions: [],
      branches: [],
      bends: [],
      annotations: [],
      tags: [],
      clamps: [],
      caps: [],
      measurements: [],
      tool: 'select',
      selectedId: null,
      selectedKind: null,
      lineConfig: loadSettings().lineConfig,
      symbolConfig: {},
      hoveredSymbolId: null,
      multiSelection: new Set<string>(),
      hiddenCategories: new Set<string>(),
      disciplines: ALL_DISCIPLINES,
      history: { past: [], future: [] },
      historyPaused: false,
      pendingBranchChoice: null,
      canvasMenu: null,
      pendingOffLineSymbol: null,
      view: { scale: 1, x: 0, y: 0 },
      scaleDialogOpen: false,
      scaleDialogTab: 'manual',
      calibrationDistancePx: null,
      settingsDialogOpen: false,
      pdfAnalysisDialogOpen: false,
      focusMode: false,
    }),
  };
});

export function clampScale(scale: number): number {
  return Math.min(Math.max(scale, 0.1), 8);
}

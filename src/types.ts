export type DataMode = 'test' | 'gpx' | 'local';
export type InputSource = 'sim' | 'gps';
export type ActivePanel = 'ride' | 'route' | 'gpx' | 'download' | 'sim';
export type MapLayout = 'off' | 'top' | 'split' | 'full';

export type NavTurnType =
  | 'straight'
  | 'slight-left'
  | 'left'
  | 'sharp-left'
  | 'slight-right'
  | 'right'
  | 'sharp-right'
  | 'summit';

export interface NavInstruction {
  type: NavTurnType;
  distanceMeters: number;
  title: string; // npr. "Desno v spust", "Ostro levo", "Naravnost na vrh"
  subtitle?: string; // npr. "nato +227 m do vrha"
  isDescentExit?: boolean;
  isJunction?: boolean;
}

export interface RouteOverlayPoint {
  lat: number;
  lon: number;
  gradePct: number;
}

export interface BranchOverlay {
  coords: GeoPoint[];
  isDescent: boolean;
  label: string;
}

export interface GeoPoint {
  lat: number;
  lon: number;
}

export interface GraphNode {
  id: string;
  lat: number;
  lon: number;
  ele: number;
}

export interface DirectedEdge {
  id: string;
  from: string;
  to: string;
  length: number; // metri
  bearing: number; // 0..360 deg
  highway: string;
  name?: string;
  isMainTestBranch?: boolean;
  /** Če gre za stranski odcep (testni ali OSM), neobvezno ime. */
  branchLabel?: string;
}

export interface SerializedGraph {
  id: string;
  name: string;
  createdAt: number;
  centerLat: number;
  centerLon: number;
  radiusKm: number;
  nodes: GraphNode[];
  edges: DirectedEdge[];
}

export interface RoadGraph {
  id: string;
  name: string;
  createdAt: number;
  centerLat: number;
  centerLon: number;
  radiusKm: number;
  nodes: Map<string, GraphNode>;
  edges: Map<string, DirectedEdge>;
  outEdges: Map<string, DirectedEdge[]>;
  inEdges: Map<string, DirectedEdge[]>;
  spatialGrid: Map<string, DirectedEdge[]>;
  gridCellDeg: number;
}

export interface TrackPoint {
  lat: number;
  lon: number;
  rawEle: number;
  ele: number; // zglajena višina
  dist: number; // kumulativna razdalja v metrih
  time?: number; // timestamp ms
  bearing: number; // 0..360 deg
}

export interface DetectedClimb {
  index: number; // 1-based
  name: string;
  startDist: number;
  endDist: number;
  startEle: number;
  endEle: number;
  lengthMeters: number;
  gainMeters: number;
  avgGrade: number;
  maxGrade: number;
}

export interface RouteTurnStep {
  distMeters: number; // kumulativna razdalja vzdolž poti
  lat: number;
  lon: number;
  type: NavTurnType;
  title: string; // npr. "Zavij desno"
  roadName?: string;
}

export interface GpxRoute {
  name: string;
  points: TrackPoint[];
  totalDist: number;
  totalGain: number;
  smoothWindowMeters: number;
  climbs: DetectedClimb[];
  /** Neobvezni eksplicitni navigacijski koraki (iz A → B kolesarskega usmerjevalnika). */
  turnSteps?: RouteTurnStep[];
  sourceKind?: 'gpx' | 'routed' | 'offline-routed';
}

export interface PlaceResult {
  name: string;
  subtitle: string;
  lat: number;
  lon: number;
}

export interface ProfileSample {
  distMeters: number; // 0..1500
  ele: number;
  gradePct: number;
}

export interface JunctionMarker {
  distMeters: number;
  nodeId: string;
  label: string;
  isDescentExit: boolean;
}

export interface BranchOption {
  edgeId: string;
  toNodeId: string;
  label: string; // npr. "Naravnost", "Desno", "Levo"
  turnDirection: 'straight' | 'left' | 'right';
  turnAngleDeg: number;
  isSelected: boolean;
  isDescent: boolean;
  previewGradePct: number;
  remainingDistMeters: number;
  remainingGainMeters: number;
  summary: string; // slovenski opis
}

export interface UpcomingJunction {
  nodeId: string;
  distanceMeters: number;
  mainOption: BranchOption;
  altOptions: BranchOption[];
  warningText: string; // npr. "Desno: izhod v spust po 180 m (-3,2 %)"
}

export interface MatchInfo {
  edgeId: string;
  t: number; // 0..1 vzdolž segmenta
  lat: number;
  lon: number;
  ele: number;
  headingDeg: number;
  lateralDistMeters: number;
}

export interface ClimbSnapshot {
  mode: DataMode;
  status: 'climb' | 'flat' | 'descent';
  lat: number;
  lon: number;
  ele: number;
  headingDeg: number;
  speedKmh: number;
  currentGradePct: number;
  remainingDistMeters: number;
  remainingGainMeters: number;
  profile: ProfileSample[]; // naslednjih 1,5 km
  junctionMarkers: JunctionMarker[];
  upcomingJunction: UpcomingJunction | null;
  nextTurn: NavInstruction | null;
  routeOverlay: RouteOverlayPoint[];
  branchOverlays: BranchOverlay[];
  summitPoint?: GeoPoint | null;
  activeClimbIndex: number; // 1-based ali 0 če ni na klancu
  totalClimbs: number;
  climbName: string;
  progressDistMeters: number;
  totalRouteDistMeters: number;
  matchedEdgeId?: string;
  lateralDistMeters?: number;
  offRoute?: boolean;
  gpxClimbs?: DetectedClimb[];
}

export interface HeartRateState {
  bpm: number;
  connected: boolean;
  simulated: boolean;
  deviceName: string | null;
  zone: 1 | 2 | 3 | 4 | 5;
  zoneLabel: string;
  zoneColor: string;
  error: string | null;
}

export interface DownloadProgress {
  phase: 'idle' | 'roads' | 'elevation' | 'saving' | 'done' | 'error';
  message: string;
  percent: number;
}

export interface SavedGraphMeta {
  id: string;
  name: string;
  createdAt: number;
  centerLat: number;
  centerLon: number;
  radiusKm: number;
  nodeCount: number;
  edgeCount: number;
}

export interface AppSettings {
  maxHr: number;
  gpxSmoothWindowMeters: number;
  useSimulatedHr: boolean;
  autoWakeLock: boolean;
  mapLayout: MapLayout;
  navEnabled: boolean;
  mapHeadingUp: boolean;
  mapTilesEnabled: boolean;
}

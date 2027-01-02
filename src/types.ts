export type DataMode = 'local' | 'gpx';
export type ActivePanel = 'ride' | 'route' | 'gpx' | 'download' | 'settings';
export type MapLayout = 'off' | 'top' | 'split' | 'full';
export type MapBaseStyle = 'cyclosm' | 'opentopo' | 'osm-dark';
export type RouteProfile = 'fastbike' | 'trekking' | 'mtb';
export type ProfileRangeMode = 500 | 1000 | 1500 | 3000 | 'summit' | 'route';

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
  title: string;
  subtitle?: string;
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

export interface RoadTileData {
  key: string; // "tx:ty"
  tx: number;
  ty: number;
  createdAt: number;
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
  time?: number;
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
  distMeters: number;
  lat: number;
  lon: number;
  type: NavTurnType;
  title: string;
  roadName?: string;
}

export interface GpxRoute {
  name: string;
  points: TrackPoint[];
  totalDist: number;
  totalGain: number;
  smoothWindowMeters: number;
  climbs: DetectedClimb[];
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
  distMeters: number;
  ele: number;
  gradePct: number;
  lat: number;
  lon: number;
}

export interface ProfileInspectPoint {
  distMeters: number;
  ele: number;
  gradePct: number;
  lat: number;
  lon: number;
}

export interface RouteAlternative {
  id: string;
  label: string;
  route: GpxRoute;
  affinityPct?: number;
  affinityRides?: number;
  isLearnedFavorite?: boolean;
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
  label: string;
  turnDirection: 'straight' | 'left' | 'right';
  turnAngleDeg: number;
  isSelected: boolean;
  isDescent: boolean;
  previewGradePct: number;
  remainingDistMeters: number;
  remainingGainMeters: number;
  summary: string;
}

export interface UpcomingJunction {
  nodeId: string;
  distanceMeters: number;
  mainOption: BranchOption;
  altOptions: BranchOption[];
  warningText: string;
}

export interface MatchInfo {
  edgeId: string;
  t: number;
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
  profile: ProfileSample[];
  profileRangeMeters: number;
  junctionMarkers: JunctionMarker[];
  upcomingJunction: UpcomingJunction | null;
  nextTurn: NavInstruction | null;
  routeOverlay: RouteOverlayPoint[];
  branchOverlays: BranchOverlay[];
  summitPoint?: GeoPoint | null;
  destinationPoint?: GeoPoint | null;
  reachedBoundaryWhileClimbing?: boolean;
  activeClimbIndex: number;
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

export interface TileCacheStats {
  roadTileCount: number;
  terrainTileCount: number;
  approxMb: number;
  activeTileKey: string | null;
  loadingTileKey: string | null;
  queuedCount: number;
}

export interface AppSettings {
  maxHr: number;
  gpxSmoothWindowMeters: number;
  autoWakeLock: boolean;
  mapLayout: MapLayout;
  mapBaseStyle: MapBaseStyle;
  mapZoom: number;
  profileRange: ProfileRangeMode;
  navEnabled: boolean;
  mapHeadingUp: boolean;
  mapTilesEnabled: boolean;
  autoTileStreaming: boolean;
  routeProfile: RouteProfile;
  autoReroute: boolean;
  learnFavoriteRoutes: boolean;
  useBarometer: boolean;
}

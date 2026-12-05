/**
 * DeepSeek Design — Host half.
 *
 * The browser half owns the workbench, the animation renderer, and the export
 * card. This half exposes:
 *
 *   1. The global Tool `deepseek_design_export_video`, which validates one
 *      export request and returns a queued receipt. The Host never renders.
 *   2. The global Tool `deepseek_design_edit_timeline`, which edits the
 *      timeline of the workbench that is open in the calling conversation.
 *      The project document stays in the browser: the Tool queues a bounded
 *      command through the in-memory timeline bridge and waits for the
 *      browser to apply and confirm it.
 *   3. The static Worker route GET /deepseek-design/export-worker.js that the
 *      Client export card starts to paint frames from model-supplied code.
 *   4. Same-origin media routes for attachments that appeared in the current
 *      Session conversation: a metadata listing and a byte stream per
 *      attachment. The workbench uses them to auto-fill its asset library.
 *   5. The same-origin timeline bridge POST /deepseek-design/api with two
 *      JSON actions: `timeline/sync` (publish the bounded project/timeline
 *      mirror, receive pending commands) and `timeline/ack` (confirm one
 *      command with the resulting timeline).
 *
 * Nothing here scans the working directory, reads the model directory, or
 * writes to disk. The old chat/model/scene bridge is gone.
 */

import { createReadStream, fstatSync, readFileSync, statSync } from 'node:fs';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Wait for the tool registry and the HTTP carrier before apply(). Declaring the
// hard dependencies makes ctx.tools and ctx.webServer available synchronously.
export const inject = ['tools', 'webServer'];

const TOOL_NAME = 'deepseek_design_export_video';
const WORKER_PATH = '/deepseek-design/export-worker.js';
const WORKER_FILE = fileURLToPath(new URL('./export-worker.js', import.meta.url));
const SESSION_MEDIA_PATH = '/deepseek-design/session-media';
const SESSION_ATTACHMENT_PATH = '/deepseek-design/session-attachment';
const SESSION_OBJECT_PATH = '/deepseek-design/session-object';
const SESSION_DELIVERABLE_PATH = '/deepseek-design/session-deliverable';
const SESSION_CACHE_LIMIT = 50;
// Per-Session retained attachment identities. The listing itself is paged, but a
// long Session otherwise keeps every image, file and delivered path in memory
// forever; the oldest entries are dropped first once this bound is exceeded.
const SESSION_RETAINED_LIMIT = 5000;
// One page of the /session-media listing; later pages are addressed with
// ?offset=. The full sorted list is never truncated, so no export becomes
// unreachable in a long Session.
const SESSION_ATTACHMENT_LIMIT = 500;
const MAX_SESSION_MEDIA_OFFSET = 1_000_000;
const DISPLAY_NAME_LIMIT = 180;
// A stored leaf name is at most 255 UTF-8 bytes (see the attachment provider's
// fileLeafName); more characters than that can never be a valid reference.
const MAX_STORED_NAME_CHARS = 255;

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.mkv']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.opus', '.flac']);
const MIME_BY_EXTENSION = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
};

const MIN_DURATION_SECONDS = 1;
const MAX_DURATION_SECONDS = 600;
const MAX_CODE_CHARS = 2_000_000;
const MAX_TITLE_CHARS = 120;

const ASPECTS = ['16:9', '2.39:1', '21:9', '4:3', '1:1', '3:4', '4:5', '9:16'];
const RESOLUTIONS = ['1080p', '4k'];
const FPS_OPTIONS = [24, 30, 60];
const DEFAULT_ASPECT = '16:9';
const DEFAULT_RESOLUTION = '1080p';
const DEFAULT_FPS = 30;

const WORKER_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-eval'",
  "connect-src 'none'",
  'img-src data: blob:',
].join('; ');

function readEnum(value, allowed, name) {
  if (typeof value !== 'string' || allowed.indexOf(value) === -1) {
    throw new Error(name + ' must be one of: ' + allowed.join(', ') + '.');
  }
  return value;
}

function readNumberEnum(value, allowed, name) {
  if (typeof value !== 'number' || allowed.indexOf(value) === -1) {
    throw new Error(name + ' must be one of: ' + allowed.join(', ') + '.');
  }
  return value;
}

function formatSeconds(value) {
  const rounded = Math.round(value * 100) / 100;
  return rounded + 's';
}

/**
 * Validate one export request exactly as the Client will consume it. The model
 * may omit aspect/resolution/fps; those resolve to the documented defaults so
 * the receipt and the Client card agree. The Host still validates in execute()
 * even though the Tool parameter schema advertises the same limits.
 */
function normalizeExportArgs(raw) {
  const args = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  const title = typeof args.title === 'string' ? args.title.trim() : '';
  if (title.length === 0) throw new Error('title is required.');

  const duration = args.duration;
  if (typeof duration !== 'number' || !Number.isFinite(duration)) {
    throw new Error('duration must be a number between 1 and 600 seconds.');
  }
  if (duration < MIN_DURATION_SECONDS || duration > MAX_DURATION_SECONDS) {
    throw new Error('duration must be between 1 and 600 seconds.');
  }

  const code = typeof args.code === 'string' ? args.code : '';
  if (code.trim().length === 0) throw new Error('code is required.');
  if (code.length > MAX_CODE_CHARS) {
    throw new Error('code must be at most ' + MAX_CODE_CHARS.toLocaleString('en-US') + ' characters.');
  }

  const aspect = args.aspect === undefined || args.aspect === null
    ? DEFAULT_ASPECT
    : readEnum(args.aspect, ASPECTS, 'aspect');
  const resolution = args.resolution === undefined || args.resolution === null
    ? DEFAULT_RESOLUTION
    : readEnum(args.resolution, RESOLUTIONS, 'resolution');
  const fps = args.fps === undefined || args.fps === null
    ? DEFAULT_FPS
    : readNumberEnum(args.fps, FPS_OPTIONS, 'fps');

  if (resolution === '4k' && fps === 60) {
    throw new Error('4k resolution cannot be combined with 60 fps; use 24 or 30 fps, or export at 1080p for 60 fps.');
  }

  return {
    title: title.slice(0, MAX_TITLE_CHARS),
    duration,
    code,
    aspect,
    resolution,
    fps,
  };
}

function queuedMessage(request) {
  return 'Queued export "' + request.title + '" - ' + formatSeconds(request.duration)
    + ' at ' + request.resolution + ', ' + request.aspect + ', ' + request.fps
    + ' fps. The animation renders in the browser and the finished file appears in the DeepSeek Design asset library.';
}

const EXPORT_VIDEO_TOOL = {
  name: TOOL_NAME,
  description: [
    'Queue a video export of a DeepSeek Design animation.',
    'Put the complete animation in `code`: it must define function draw(ctx, t, width, height)',
    'and paint every frame with the Canvas 2D API, where t is the frame time in seconds.',
    'The code runs in a sandboxed same-origin Worker with network access disabled.',
    'The Host only validates and queues the request; the animation renders in the browser',
    'and the finished file appears in the DeepSeek Design asset library for the user to drag onto the timeline.',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        maxLength: MAX_TITLE_CHARS,
        description: 'Short export name (at most 120 characters) shown on the export card and used as the download filename.',
      },
      duration: {
        type: 'number',
        minimum: MIN_DURATION_SECONDS,
        maximum: MAX_DURATION_SECONDS,
        description: 'Animation length in seconds, from 1 to 600.',
      },
      code: {
        type: 'string',
        maxLength: MAX_CODE_CHARS,
        description: 'Complete JavaScript source for the animation. It must define function draw(ctx, t, width, height) using only the supplied Canvas 2D context, and must not fetch or create external resources. Maximum 2,000,000 characters.',
      },
      aspect: {
        type: 'string',
        enum: ASPECTS,
        description: 'Output aspect ratio. Defaults to 16:9.',
      },
      resolution: {
        type: 'string',
        enum: RESOLUTIONS,
        description: 'Output resolution: 1080p or 4k. Defaults to 1080p.',
      },
      fps: {
        type: 'number',
        enum: FPS_OPTIONS,
        description: 'Frame rate: 24, 30, or 60. Defaults to 30. 4k resolution cannot use 60 fps.',
      },
    },
    required: ['title', 'duration', 'code'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['queued'],
          description: 'Set to "queued" once the export request is accepted.',
        },
        message: {
          type: 'string',
          description: 'Human-readable receipt shown to the user.',
        },
      },
      required: ['status', 'message'],
      additionalProperties: false,
    },
    render(_args, value) {
      const message = value !== null && typeof value === 'object' && typeof value.message === 'string' && value.message.length > 0
        ? value.message
        : 'The export is queued.';
      return [{ type: 'text', text: message }];
    },
  },
  async execute(args) {
    const request = normalizeExportArgs(args);
    return { status: 'queued', message: queuedMessage(request) };
  },
};

/* ------------------------------------------------------------------------- *
 * Conversation timeline bridge
 *
 * The workbench owns the project document and the timeline (browser store).
 * This half exposes the reverse direction of the existing Session-media
 * routes: a small, bounded, in-memory bridge that lets the global
 * `deepseek_design_edit_timeline` Tool edit the timeline of the workbench that
 * is open in the calling conversation.
 *
 *   POST /deepseek-design/api  {kind:"timeline/sync"|"timeline/ack", ...}
 *
 * The browser publishes a bounded project/timeline mirror and pulls queued
 * commands; it acknowledges each command with the resulting timeline, which
 * settles the waiting Tool call. Nothing is written to disk, nothing is read
 * from disk, and all payloads are validated and size-capped.
 * ------------------------------------------------------------------------- */

const TIMELINE_TOOL_NAME = 'deepseek_design_edit_timeline';
const BRIDGE_PATH = '/deepseek-design/api';
const BRIDGE_VERSION = 1;
const BRIDGE_HEADER = 'x-dsh-design-bridge';
const BRIDGE_MAX_BODY_BYTES = 512 * 1024;
const BRIDGE_SNAPSHOT_TTL_MS = 30_000;
const BRIDGE_ACK_TIMEOUT_MS = 2_500;
const BRIDGE_MAX_SESSIONS = 20;
const BRIDGE_MAX_PENDING_COMMANDS = 8;
const BRIDGE_MAX_CLIPS = 2_000;
const BRIDGE_MAX_OPERATIONS = 100;
const BRIDGE_ID_CHARS = 200;
const BRIDGE_IDLE_MS = 5 * 60_000;
const BRIDGE_MIN_CLIP_SECONDS = 0.5;
const TIMELINE_ACTION_VALUES = ['describe', 'edit', 'undo', 'redo'];
const TIMELINE_OPERATION_KINDS = ['move', 'trim', 'split', 'delete', 'duplicate', 'select'];
const TIMELINE_TRACKS = ['video', 'audio', 'music'];
const TIMELINE_EDGES = ['start', 'end'];
const MAX_TIMELINE_SECONDS = 7 * 24 * 60 * 60;
const TIMELINE_MAX_DESCRIBED_CLIPS_PER_TRACK = 100;
const TIMELINE_MAX_SELECTED_CLIPS = 200;

/** A bridge request failure that carries an HTTP status and a stable code. */
class BridgeError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'BridgeError';
    this.status = status;
    this.code = code;
  }
}

/** sessionId -> { sessionId, snapshot, updatedAt, commands, waiters, results } */
const bridgeSessions = new Map();

function pruneBridgeSessions(now = Date.now()) {
  for (const [sessionId, entry] of bridgeSessions) {
    if (entry.waiters.size > 0) continue;
    if (now - entry.updatedAt > BRIDGE_IDLE_MS) bridgeSessions.delete(sessionId);
  }
}

function bridgeEntryFor(sessionId, create = false) {
  pruneBridgeSessions();
  let entry = bridgeSessions.get(sessionId);
  if (entry === undefined && create) {
    entry = {
      sessionId,
      snapshot: null,
      updatedAt: Date.now(),
      commands: new Map(),
      waiters: new Map(),
      results: new Map(),
    };
    bridgeSessions.set(sessionId, entry);
    while (bridgeSessions.size > BRIDGE_MAX_SESSIONS) {
      let oldestKey = null;
      for (const [key, candidate] of bridgeSessions) {
        if (candidate.waiters.size > 0) continue;
        if (oldestKey === null || candidate.updatedAt < bridgeSessions.get(oldestKey).updatedAt) oldestKey = key;
      }
      if (oldestKey === null) break;
      bridgeSessions.delete(oldestKey);
    }
  }
  return entry;
}

function pruneBridgeResults(entry, now = Date.now()) {
  for (const [requestId, record] of entry.results) {
    if (now - record.at > BRIDGE_IDLE_MS) entry.results.delete(requestId);
  }
}

function readBridgeId(value, name) {
  if (typeof value !== 'string') throw new BridgeError(400, 'invalid-request', name + ' must be a string.');
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > BRIDGE_ID_CHARS) {
    throw new BridgeError(400, 'invalid-request', name + ' must be 1-' + BRIDGE_ID_CHARS + ' characters.');
  }
  return trimmed;
}

function readBridgeEnum(value, allowed, name) {
  if (typeof value !== 'string' || allowed.indexOf(value) === -1) {
    throw new BridgeError(400, 'invalid-request', name + ' must be one of: ' + allowed.join(', ') + '.');
  }
  return value;
}

function readBridgeSeconds(value, name, max = MAX_TIMELINE_SECONDS) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BridgeError(400, 'invalid-request', name + ' must be a finite number of seconds.');
  }
  if (value < 0 || value > max) {
    throw new BridgeError(400, 'invalid-request', name + ' must be between 0 and ' + max + ' seconds.');
  }
  return Math.round(value * 1000) / 1000;
}

function readBridgeRevision(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new BridgeError(400, 'invalid-request', 'timeline revision must be a non-negative integer.');
  }
  return value;
}

function readBridgeClip(raw, track) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BridgeError(400, 'invalid-request', 'Every timeline clip must be an object.');
  }
  const clip = {
    id: readBridgeId(raw.id, 'timeline clip id'),
    track: readBridgeEnum(raw.track === undefined || raw.track === null ? track : raw.track, TIMELINE_TRACKS, 'clip track'),
    kind: typeof raw.kind === 'string' ? raw.kind.slice(0, 40) : '',
    name: typeof raw.name === 'string' ? raw.name.slice(0, 200) : '',
    start: readBridgeSeconds(raw.start, 'clip start'),
    duration: readBridgeSeconds(raw.duration, 'clip duration'),
    sourceIn: raw.sourceIn === undefined ? 0 : readBridgeSeconds(raw.sourceIn, 'clip sourceIn'),
    sourceDuration: raw.sourceDuration === undefined ? 0 : readBridgeSeconds(raw.sourceDuration, 'clip sourceDuration'),
  };
  if (clip.duration <= 0) {
    throw new BridgeError(400, 'invalid-request', 'Clip "' + clip.id + '" must have a positive duration.');
  }
  if (clip.start + clip.duration > MAX_TIMELINE_SECONDS + 0.002) {
    throw new BridgeError(400, 'invalid-request', 'Clip "' + clip.id + '" ends after the 7-day timeline limit.');
  }
  if (typeof raw.assetId === 'string' && raw.assetId.length > 0) clip.assetId = raw.assetId.slice(0, BRIDGE_ID_CHARS);
  if (typeof raw.generationId === 'string' && raw.generationId.length > 0) clip.generationId = raw.generationId.slice(0, BRIDGE_ID_CHARS);
  return clip;
}

function readBridgeTimeline(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const timeline = { video: [], audio: [], music: [] };
  let total = 0;
  for (const track of TIMELINE_TRACKS) {
    const list = Array.isArray(source[track]) ? source[track] : [];
    for (const item of list) {
      total += 1;
      if (total > BRIDGE_MAX_CLIPS) {
        throw new BridgeError(413, 'snapshot-too-large', 'The workbench timeline has more than ' + BRIDGE_MAX_CLIPS + ' clips and cannot be mirrored.');
      }
      timeline[track].push(readBridgeClip(item, track));
    }
  }
  return timeline;
}

function readBridgeSnapshot(body) {
  const projectId = readBridgeId(body.projectId, 'projectId');
  return {
    projectId,
    projectName: typeof body.projectName === 'string' ? body.projectName.slice(0, 200) : '',
    aspect: typeof body.aspect === 'string' ? body.aspect.slice(0, 20) : '16:9',
    revision: readBridgeRevision(body.revision),
    timeline: readBridgeTimeline(body.timeline),
    selectedClipIds: Array.isArray(body.selectedClipIds)
      ? body.selectedClipIds.filter((id) => typeof id === 'string' && id.length > 0).slice(0, TIMELINE_MAX_SELECTED_CLIPS)
      : [],
    editing: body.editing === true,
  };
}

function bridgeTimelineDuration(timeline) {
  let duration = 0;
  for (const track of TIMELINE_TRACKS) {
    for (const clip of timeline[track]) duration = Math.max(duration, clip.start + clip.duration);
  }
  return Math.round(duration * 1000) / 1000;
}

function bridgeClipSummary(clip) {
  const summary = {
    id: clip.id,
    track: clip.track,
    kind: clip.kind,
    name: clip.name,
    start: clip.start,
    duration: clip.duration,
    end: Math.round((clip.start + clip.duration) * 1000) / 1000,
    sourceIn: clip.sourceIn,
    sourceDuration: clip.sourceDuration,
  };
  if (clip.assetId !== undefined) summary.assetId = clip.assetId;
  if (clip.generationId !== undefined) summary.generationId = clip.generationId;
  return summary;
}

function bridgeProjectSummary(snapshot) {
  return {
    projectId: snapshot.projectId,
    projectName: snapshot.projectName,
    aspect: snapshot.aspect,
    duration: bridgeTimelineDuration(snapshot.timeline),
    revision: snapshot.revision,
    selectedClipIds: snapshot.selectedClipIds.slice(),
    editing: snapshot.editing === true,
    totalClips: TIMELINE_TRACKS.reduce((sum, track) => sum + snapshot.timeline[track].length, 0),
  };
}

function findBridgeClip(snapshot, clipId) {
  for (const track of TIMELINE_TRACKS) {
    const clip = snapshot.timeline[track].find((candidate) => candidate.id === clipId);
    if (clip !== undefined) return clip;
  }
  return undefined;
}

function describeBridgeTimeline(snapshot, { track = null, clipIds = null } = {}) {
  const wanted = clipIds !== null && clipIds.length > 0 ? new Set(clipIds) : null;
  const tracks = [];
  let totalClips = 0;
  let included = 0;
  let truncated = false;
  for (const trackId of TIMELINE_TRACKS) {
    if (track !== null && trackId !== track) continue;
    const clips = snapshot.timeline[trackId].filter((clip) => wanted === null || wanted.has(clip.id));
    totalClips += clips.length;
    const limited = clips.slice(0, TIMELINE_MAX_DESCRIBED_CLIPS_PER_TRACK);
    if (limited.length < clips.length) truncated = true;
    included += limited.length;
    tracks.push({
      track: trackId,
      totalClips: clips.length,
      clips: limited.map(bridgeClipSummary),
    });
  }
  if (wanted === null && totalClips > included) truncated = true;
  return { tracks, truncated, totalClips };
}

function readBridgeClipIds(value, allowEmpty = false) {
  if (!Array.isArray(value)) {
    throw new BridgeError(400, 'invalid-request', 'clipIds must be an array of clip ids.');
  }
  if (value.length === 0 && allowEmpty !== true) {
    throw new BridgeError(400, 'invalid-request', 'clipIds must contain at least one clip id.');
  }
  if (value.length > BRIDGE_MAX_OPERATIONS) {
    throw new BridgeError(400, 'invalid-request', 'clipIds may contain at most ' + BRIDGE_MAX_OPERATIONS + ' ids.');
  }
  return value.map((id, index) => readBridgeId(id, 'clipIds[' + index + ']'));
}

function readBridgeTimelineOperation(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BridgeError(400, 'invalid-operation', 'Every operation must be an object.');
  }
  const kind = readBridgeEnum(raw.kind, TIMELINE_OPERATION_KINDS, 'operation kind');
  switch (kind) {
    case 'move': {
      const operation = { kind, clipId: readBridgeId(raw.clipId, 'clipId'), start: readBridgeSeconds(raw.start, 'start') };
      if (raw.track !== undefined && raw.track !== null) operation.track = readBridgeEnum(raw.track, TIMELINE_TRACKS, 'track');
      return operation;
    }
    case 'trim':
      return {
        kind,
        clipId: readBridgeId(raw.clipId, 'clipId'),
        edge: readBridgeEnum(raw.edge, TIMELINE_EDGES, 'edge'),
        time: readBridgeSeconds(raw.time, 'time'),
      };
    case 'split':
      return { kind, clipId: readBridgeId(raw.clipId, 'clipId'), at: readBridgeSeconds(raw.at, 'at') };
    case 'delete':
      return { kind, clipIds: readBridgeClipIds(raw.clipIds) };
    case 'duplicate': {
      const operation = { kind, clipId: readBridgeId(raw.clipId, 'clipId') };
      if (raw.start !== undefined && raw.start !== null) operation.start = readBridgeSeconds(raw.start, 'start');
      return operation;
    }
    case 'select':
      return { kind, clipIds: readBridgeClipIds(raw.clipIds === undefined || raw.clipIds === null ? [] : raw.clipIds, true) };
    default:
      throw new BridgeError(400, 'invalid-operation', 'Unsupported operation kind.');
  }
}

function validateBridgeOperations(snapshot, operations) {
  for (const operation of operations) {
    if (operation.kind === 'select') continue;
    if (operation.kind === 'delete') {
      for (const clipId of operation.clipIds) {
        if (findBridgeClip(snapshot, clipId) === undefined) {
          throw new BridgeError(409, 'unknown-clip', 'Clip "' + clipId + '" is not on the timeline. Call action "describe" for the current clip ids.');
        }
      }
      continue;
    }
    const clip = findBridgeClip(snapshot, operation.clipId);
    if (clip === undefined) {
      throw new BridgeError(409, 'unknown-clip', 'Clip "' + operation.clipId + '" is not on the timeline. Call action "describe" for the current clip ids.');
    }
    const clipStart = clip.start;
    const clipEnd = clip.start + clip.duration;
    if (operation.kind === 'trim') {
      const inside = operation.edge === 'start' ? operation.time < clipEnd : operation.time > clipStart;
      if (!inside) {
        throw new BridgeError(
          409,
          'invalid-operation',
          'Clip "' + clip.id + '" spans ' + formatSeconds(clipStart) + '-' + formatSeconds(clipEnd)
          + '; trimming the ' + operation.edge + ' to ' + formatSeconds(operation.time) + ' would remove the whole clip.',
        );
      }
    }
    if (operation.kind === 'split') {
      if (operation.at <= clipStart || operation.at >= clipEnd) {
        throw new BridgeError(
          409,
          'invalid-operation',
          'Clip "' + clip.id + '" spans ' + formatSeconds(clipStart) + '-' + formatSeconds(clipEnd)
          + '; the split point ' + formatSeconds(operation.at) + ' is outside that range.',
        );
      }
    }
  }
}

function bridgeUnavailableMessage(sessionId, reason) {
  if (reason === 'stale') {
    return 'The DeepSeek Design workbench connection for this conversation is stale (it was closed or reloaded). Ask the user to open the DeepSeek Design workbench in this conversation again, then retry.';
  }
  const openElsewhere = [...bridgeSessions.values()].some((entry) => entry.sessionId !== sessionId
    && entry.snapshot !== null
    && Date.now() - entry.updatedAt <= BRIDGE_SNAPSHOT_TTL_MS);
  if (openElsewhere) {
    return 'The DeepSeek Design workbench is open in a different conversation. Ask the user to open the DeepSeek Design workbench in this conversation, then retry.';
  }
  return 'The DeepSeek Design workbench is not open in this conversation. Ask the user to open DeepSeek Design (the sidebar panel or the "DeepSeek Design" conversation header action) with a project, keep it open, then retry.';
}

function requireLiveBridge(sessionId) {
  const entry = bridgeEntryFor(sessionId);
  if (entry === undefined || entry.snapshot === null) {
    throw new Error(bridgeUnavailableMessage(sessionId, 'absent'));
  }
  if (Date.now() - entry.updatedAt > BRIDGE_SNAPSHOT_TTL_MS) {
    throw new Error(bridgeUnavailableMessage(sessionId, 'stale'));
  }
  return entry;
}

function describeTimelineTool(sessionId, options) {
  const entry = requireLiveBridge(sessionId);
  const snapshot = entry.snapshot;
  const described = describeBridgeTimeline(snapshot, options);
  const project = bridgeProjectSummary(snapshot);
  return {
    status: 'described',
    message: 'Project "' + (project.projectName || 'Untitled') + '" has ' + project.totalClips
      + ' clip(s), ' + formatSeconds(project.duration) + ' long, revision ' + project.revision + '.'
      + (described.truncated ? ' The clip list is truncated; pass track or clipIds to narrow it.' : ''),
    project,
    tracks: described.tracks,
    truncated: described.truncated,
    applied: {},
  };
}

function normalizeTimelineToolArgs(raw) {
  const args = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const action = readBridgeEnum(args.action, TIMELINE_ACTION_VALUES, 'action');
  const requestId = typeof args.requestId === 'string' && args.requestId.trim().length > 0
    ? args.requestId.trim().slice(0, 100)
    : null;
  let operations = [];
  if (action === 'edit') {
    if (!Array.isArray(args.operations) || args.operations.length === 0) {
      throw new Error('edit requires a non-empty operations array.');
    }
    if (args.operations.length > BRIDGE_MAX_OPERATIONS) {
      throw new Error('At most ' + BRIDGE_MAX_OPERATIONS + ' operations are allowed per call.');
    }
    operations = args.operations.map(readBridgeTimelineOperation);
  } else if (args.operations !== undefined) {
    throw new Error('operations is only accepted with action "edit".');
  }
  const track = args.track === undefined || args.track === null ? null : readBridgeEnum(args.track, TIMELINE_TRACKS, 'track');
  const clipIds = Array.isArray(args.clipIds)
    ? args.clipIds.filter((id) => typeof id === 'string' && id.length > 0).slice(0, TIMELINE_MAX_SELECTED_CLIPS)
    : null;
  return { action, operations, requestId, track, clipIds };
}

function waitForBridgeAck(entry, command, signal) {
  return new Promise((resolve) => {
    let settled = false;
    let waiter;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      entry.waiters.delete(command.id);
      if (signal !== null && signal !== undefined && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve(outcome);
    };
    const onAbort = () => finish({ settled: false, aborted: true });
    const timer = setTimeout(() => finish({ settled: false, aborted: false }), BRIDGE_ACK_TIMEOUT_MS);
    timer.unref?.();
    waiter = (ack) => finish({ settled: true, ack });
    entry.waiters.set(command.id, waiter);
    if (signal !== null && signal !== undefined && typeof signal.addEventListener === 'function') {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function submitBridgeCommand(sessionId, parsed, signal) {
  const entry = requireLiveBridge(sessionId);
  const snapshot = entry.snapshot;
  if (snapshot.editing === true) {
    throw new Error('The user is currently dragging clips in the timeline. Wait until the drag finishes, then retry.');
  }
  if (entry.commands.size >= BRIDGE_MAX_PENDING_COMMANDS) {
    throw new Error('The workbench already has ' + entry.commands.size + ' unfinished edit(s). Wait a moment, then retry.');
  }
  validateBridgeOperations(snapshot, parsed.operations);
  const now = Date.now();
  pruneBridgeResults(entry, now);
  if (parsed.requestId !== null) {
    const cached = entry.results.get(parsed.requestId);
    if (cached !== undefined) return cached.result;
  }
  const commandId = 'cmd_' + createHash('sha1').update(sessionId + ':' + now + ':' + Math.random()).digest('hex').slice(0, 24);
  const command = {
    id: commandId,
    requestId: parsed.requestId,
    action: parsed.action,
    operations: parsed.operations,
    expectedRevision: snapshot.revision,
    expectedProjectId: snapshot.projectId,
    at: now,
  };
  entry.commands.set(command.id, command);
  entry.updatedAt = now;
  const outcome = await waitForBridgeAck(entry, command, signal);
  if (outcome.settled !== true) {
    entry.commands.delete(command.id);
    if (outcome.aborted === true) {
      return {
        status: 'pending',
        message: 'The edit request was cancelled before the workbench confirmed it. Call action "describe" to check the timeline before retrying.',
        project: bridgeProjectSummary(snapshot),
        tracks: [],
        truncated: false,
        applied: {},
      };
    }
    return {
      status: 'pending',
      message: 'The edit was queued but the workbench did not confirm it within ' + (BRIDGE_ACK_TIMEOUT_MS / 1000)
        + ' s. Call action "describe" to see whether it was applied before retrying; do not repeat the same edit blindly.',
      project: bridgeProjectSummary(entry.snapshot ?? snapshot),
      tracks: [],
      truncated: false,
      applied: {},
    };
  }
  const ack = outcome.ack;
  if (ack.ok !== true) {
    const message = typeof ack.error === 'string' && ack.error.length > 0
      ? ack.error
      : 'The workbench rejected the edit.';
    throw new Error(message);
  }
  const project = entry.snapshot === null ? bridgeProjectSummary(snapshot) : bridgeProjectSummary(entry.snapshot);
  const described = describeBridgeTimeline(entry.snapshot ?? snapshot, {});
  const fallbackMessage = parsed.action === 'undo'
    ? 'Undid one timeline step. The timeline is now revision ' + project.revision + '.'
    : parsed.action === 'redo'
      ? 'Redid one timeline step. The timeline is now revision ' + project.revision + '.'
      : 'Applied ' + parsed.operations.length + ' operation(s). The timeline is now revision ' + project.revision + '.';
  const result = {
    status: 'applied',
    message: typeof ack.message === 'string' && ack.message.length > 0
      ? ack.message
      : fallbackMessage,
    project,
    tracks: described.tracks,
    truncated: described.truncated,
    applied: ack.result !== null && typeof ack.result === 'object' ? ack.result : {},
  };
  if (parsed.requestId !== null) entry.results.set(parsed.requestId, { at: Date.now(), result });
  return result;
}

const TIMELINE_TOOL = {
  name: TIMELINE_TOOL_NAME,
  description: [
    'Edit the timeline of the DeepSeek Design workbench that is open in this conversation.',
    'The user must have the DeepSeek Design workbench open in this Session with an active project;',
    'otherwise the tool explains what to ask the user for. Read the current clips with action "describe" first,',
    'then send action "edit" with one or more operations. All operations of one call apply together and are a single undo step.',
    'Timeline times are seconds from the start of the project. Moves and trims keep clips inside their track;',
    'splits cut at an exact time; deletes and duplicates accept clip ids. Changes appear in the workbench immediately',
    'and save with the project. Use action "undo" or "redo" to step the timeline history.',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: TIMELINE_ACTION_VALUES,
        description: 'describe reads the current timeline; edit applies operations; undo/redo step the timeline history.',
      },
      operations: {
        type: 'array',
        maxItems: BRIDGE_MAX_OPERATIONS,
        description: [
          'Operations applied atomically by action "edit". Each item is one of:',
          '{kind:"move", clipId, start, track?} move a clip to a new start time;',
          '{kind:"trim", clipId, edge:"start"|"end", time} cut a clip in/out point to an absolute timeline time;',
          '{kind:"split", clipId, at} split one clip at a timeline time into two;',
          '{kind:"delete", clipIds:[...]}; {kind:"duplicate", clipId, start?}; {kind:"select", clipIds:[...]}.',
        ].join(' '),
        items: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: TIMELINE_OPERATION_KINDS,
              description: 'Operation kind.',
            },
            clipId: {
              type: 'string',
              description: 'Target clip id from action "describe" (not used by delete/select).',
            },
            clipIds: {
              type: 'array',
              items: { type: 'string' },
              maxItems: BRIDGE_MAX_OPERATIONS,
              description: 'Target clip ids for delete or select.',
            },
            start: {
              type: 'number',
              minimum: 0,
              description: 'New timeline start in seconds (move, or duplicate placement).',
            },
            track: {
              type: 'string',
              enum: TIMELINE_TRACKS,
              description: 'Destination track for move. Defaults to the clip’s current track.',
            },
            edge: {
              type: 'string',
              enum: TIMELINE_EDGES,
              description: 'Which edge to trim: "start" changes the in-point, "end" changes the out-point.',
            },
            time: {
              type: 'number',
              minimum: 0,
              description: 'Absolute timeline time of the trimmed edge in seconds.',
            },
            at: {
              type: 'number',
              minimum: 0,
              description: 'Absolute timeline time to split at, in seconds.',
            },
          },
          required: ['kind'],
          additionalProperties: false,
        },
      },
      track: {
        type: 'string',
        enum: TIMELINE_TRACKS,
        description: 'describe only: list one track instead of all three.',
      },
      clipIds: {
        type: 'array',
        items: { type: 'string' },
        maxItems: TIMELINE_MAX_SELECTED_CLIPS,
        description: 'describe only: list just these clip ids.',
      },
      requestId: {
        type: 'string',
        maxLength: 100,
        description: 'Idempotency key for edit/undo/redo. Repeat the same value when retrying the same change so it cannot apply twice.',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['described', 'applied', 'pending'],
          description: 'Whether the timeline was read, applied and confirmed, or is still waiting for the workbench.',
        },
        message: {
          type: 'string',
          description: 'Human-readable result shown to the user.',
        },
        project: {
          type: 'object',
          additionalProperties: true,
          description: 'Project summary: id, name, aspect, duration, revision, selection, total clips.',
        },
        tracks: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description: 'Current clips per track after the call.',
        },
        truncated: {
          type: 'boolean',
          description: 'True when the clip list was shortened; narrow with track or clipIds.',
        },
        applied: {
          type: 'object',
          additionalProperties: true,
          description: 'Per-operation receipt for an applied edit.',
        },
      },
      required: ['status', 'message'],
      additionalProperties: false,
    },
    render(_args, value) {
      const message = value !== null && typeof value === 'object' && typeof value.message === 'string' && value.message.length > 0
        ? value.message
        : 'The timeline request finished.';
      return [{ type: 'text', text: message }];
    },
  },
  async execute(args, exec) {
    const sessionId = exec !== null && typeof exec === 'object' && exec.agent !== null && typeof exec.agent === 'object'
      ? exec.agent.id
      : undefined;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('deepseek_design_edit_timeline can only run inside a Session conversation; no Session context was available.');
    }
    const parsed = normalizeTimelineToolArgs(args);
    if (parsed.action === 'describe') return describeTimelineTool(sessionId, { track: parsed.track, clipIds: parsed.clipIds });
    const entry = requireLiveBridge(sessionId);
    if (parsed.action === 'undo' || parsed.action === 'redo') {
      const snapshot = entry.snapshot;
      if (snapshot.editing === true) {
        throw new Error('The user is currently dragging clips in the timeline. Wait until the drag finishes, then retry.');
      }
      if (entry.commands.size >= BRIDGE_MAX_PENDING_COMMANDS) {
        throw new Error('The workbench already has ' + entry.commands.size + ' unfinished edit(s). Wait a moment, then retry.');
      }
      return submitBridgeCommand(sessionId, { ...parsed, operations: [] }, exec.signal);
    }
    return submitBridgeCommand(sessionId, parsed, exec.signal);
  },
};

/* ------------------------------------------------------------------------- *
 * Bridge HTTP transport
 * ------------------------------------------------------------------------- */

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let tooLarge = false;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (tooLarge) return;
      bytes += chunk.length;
      if (bytes > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      if (tooLarge) {
        fail(new BridgeError(413, 'body-too-large', 'Request body exceeds ' + limit + ' bytes.'));
        return;
      }
      settled = true;
      let parsed;
      try {
        parsed = chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reject(new BridgeError(400, 'invalid-json', 'Request body is not valid JSON.'));
        return;
      }
      resolve(parsed);
    });
    req.on('error', () => fail(new BridgeError(400, 'request-aborted', 'Request aborted.')));
    req.on('aborted', () => fail(new BridgeError(400, 'request-aborted', 'Request aborted.')));
  });
}

function sendBridgeJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-length', Buffer.byteLength(body));
  res.end(body);
}

function sendBridgeFailure(res, error) {
  const status = error instanceof BridgeError ? error.status : 500;
  const code = error instanceof BridgeError ? error.code : 'internal-error';
  const message = error instanceof BridgeError ? error.message : 'The timeline bridge failed.';
  if (!res.headersSent && !res.destroyed) sendBridgeJson(res, status, { ok: false, v: BRIDGE_VERSION, error: { code, message } });
}

function handleBridgeSync(req, res, body) {
  const sessionId = readBridgeId(body.sessionId, 'sessionId');
  const entry = bridgeEntryFor(sessionId, true);
  if (body.projectId !== undefined || body.timeline !== undefined) {
    entry.snapshot = readBridgeSnapshot(body);
  } else if (entry.snapshot === null) {
    throw new BridgeError(409, 'not-published', 'The workbench has not published a project yet.');
  }
  entry.updatedAt = Date.now();
  const commands = [];
  for (const command of entry.commands.values()) {
    if (commands.length >= BRIDGE_MAX_PENDING_COMMANDS) break;
    commands.push({
      id: command.id,
      action: command.action,
      operations: command.operations,
      expectedRevision: command.expectedRevision,
      expectedProjectId: command.expectedProjectId,
    });
  }
  sendBridgeJson(res, 200, {
    ok: true,
    v: BRIDGE_VERSION,
    serverTime: Date.now(),
    commands,
  });
}

function handleBridgeAck(req, res, body) {
  const sessionId = readBridgeId(body.sessionId, 'sessionId');
  const commandId = readBridgeId(body.commandId, 'commandId');
  const now = Date.now();
  const entry = bridgeEntryFor(sessionId, body.timeline !== undefined || body.projectId !== undefined);
  if (entry === undefined) {
    sendBridgeJson(res, 409, { ok: false, v: BRIDGE_VERSION, error: { code: 'unknown-session', message: 'This Session has no timeline bridge; reconnect by calling describe again.' } });
    return;
  }
  if (body.projectId !== undefined || body.timeline !== undefined) entry.snapshot = readBridgeSnapshot(body);
  entry.commands.delete(commandId);
  entry.updatedAt = now;
  const ack = {
    ok: body.ok === true,
    error: typeof body.error === 'string' ? body.error.slice(0, 1000) : '',
    message: typeof body.message === 'string' ? body.message.slice(0, 1000) : '',
    result: body.result !== null && typeof body.result === 'object' ? body.result : null,
  };
  const waiter = entry.waiters.get(commandId);
  if (waiter !== undefined) waiter(ack);
  sendBridgeJson(res, 200, { ok: true, v: BRIDGE_VERSION, serverTime: now });
}

async function handleBridgeRequest(req, res) {
  const method = typeof req.method === 'string' ? req.method.toUpperCase() : '';
  if (method !== 'POST') {
    res.statusCode = 405;
    res.setHeader('allow', 'POST');
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.end('Method Not Allowed');
    req.resume();
    return;
  }
  try {
    const header = req.headers[BRIDGE_HEADER];
    if (header !== '1') throw new BridgeError(403, 'invalid-bridge-header', 'Missing bridge header.');
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      throw new BridgeError(415, 'invalid-content-type', 'Content-Type must be application/json.');
    }
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.length > 0) {
      let originHost = '';
      try {
        originHost = new URL(origin).host;
      } catch {
        originHost = '';
      }
      const requestHost = typeof req.headers.host === 'string' ? req.headers.host : '';
      if (originHost.length === 0 || originHost !== requestHost) {
        throw new BridgeError(403, 'invalid-origin', 'Cross-origin bridge requests are refused.');
      }
    }
    const body = await readJsonBody(req, BRIDGE_MAX_BODY_BYTES);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new BridgeError(400, 'invalid-request', 'Request body must be a JSON object.');
    }
    if (body.v !== undefined && body.v !== BRIDGE_VERSION) {
      throw new BridgeError(400, 'unsupported-version', 'Unsupported bridge protocol version.');
    }
    if (body.kind === 'timeline/sync') {
      handleBridgeSync(req, res, body);
      return;
    }
    if (body.kind === 'timeline/ack') {
      handleBridgeAck(req, res, body);
      return;
    }
    throw new BridgeError(400, 'unknown-kind', 'Unknown bridge request kind.');
  } catch (error) {
    sendBridgeFailure(res, error);
  }
}

function sendMethodNotAllowed(res) {
  const body = 'Method Not Allowed';
  res.statusCode = 405;
  res.setHeader('allow', 'GET, HEAD');
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-length', Buffer.byteLength(body));
  res.end(body);
}

function sendWorkerUnavailable(res) {
  const body = 'The DeepSeek Design export worker is unavailable.';
  res.statusCode = 500;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-length', Buffer.byteLength(body));
  res.end(body);
}

/**
 * Serve the fixed worker script straight from the package directory. The route
 * is same-origin and static: the body never depends on the request or the user.
 */
function handleWorkerRequest(req, res) {
  const method = typeof req.method === 'string' ? req.method.toUpperCase() : '';
  if (method !== 'GET' && method !== 'HEAD') {
    sendMethodNotAllowed(res);
    req.resume();
    return;
  }

  let source;
  try {
    source = readFileSync(WORKER_FILE);
  } catch {
    sendWorkerUnavailable(res);
    return;
  }

  res.statusCode = 200;
  res.setHeader('content-type', 'text/javascript; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-security-policy', WORKER_CONTENT_SECURITY_POLICY);
  res.setHeader('content-length', source.byteLength);
  res.end(method === 'HEAD' ? undefined : source);
}

const sessionAttachmentCache = new Map();

function getService(ctx, name) {
  try {
    if (ctx !== null && ctx !== undefined && typeof ctx.get === 'function') return ctx.get(name);
  } catch {
    // Optional services stay optional.
  }
  return undefined;
}

function extensionOf(name) {
  const match = String(name || '').toLowerCase().match(/(\.[a-z0-9]+)$/);
  return match === null ? '' : match[1];
}

function kindForName(name) {
  const extension = extensionOf(name);
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (VIDEO_EXTENSIONS.has(extension)) return 'video';
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio';
  return null;
}

function mimeForName(name) {
  return MIME_BY_EXTENSION[extensionOf(name)] ?? 'application/octet-stream';
}

/**
 * The full stored leaf name carried by an attachment reference. The attachment
 * provider only accepts a ref whose name equals the stored leaf name, so this
 * value must never be shortened; only the display name may be truncated.
 */
function storedLeafName(ref) {
  if (ref === null || typeof ref !== 'object' || typeof ref.name !== 'string') return '';
  const name = ref.name.trim();
  return name.length > 0 ? name : '';
}

/**
 * Truncate text on a code-point boundary and replace any lone surrogate.
 *
 * Display names and HTTP header values must never split a non-BMP character:
 * `encodeURIComponent` throws on a lone surrogate, which used to turn a legal
 * long emoji file name into a 404. Iterating a string yields whole code points,
 * so a split pair can no longer be produced; the final replace also repairs a
 * name the filesystem itself handed over with an unpaired surrogate.
 */
function truncateSafeText(value, limit) {
  const source = String(value ?? '');
  let output = '';
  let count = 0;
  for (const character of source) {
    if (count >= limit) break;
    output += character;
    count += 1;
  }
  return output.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '_');
}

/** Short display name for listings and telemetry; never use it in a provider ref. */
function displayNameFor(name) {
  return truncateSafeText(String(name || '').trim(), DISPLAY_NAME_LIMIT);
}

/** Full stored leaf name used when a cached item is handed back to the provider. */
function providerRefName(item) {
  const stored = item !== null && typeof item === 'object' ? storedLeafName(item.ref) : '';
  if (stored.length > 0) return stored;
  return typeof item?.name === 'string' && item.name.length > 0 ? item.name : 'file';
}

function normalizeSessionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : null;
}

function normalizeAttachmentId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 260 ? value : null;
}

function pruneRetainedMap(map) {
  while (map.size > SESSION_RETAINED_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function touchSortedSnapshot(entry) {
  entry.sortedAt = entry.itemsVersion;
  entry.sorted = null;
}

function attachmentCacheFor(sessionId) {
  let entry = sessionAttachmentCache.get(sessionId);
  if (entry !== undefined) {
    // Move a used Session to the back so the oldest idle one is evicted first
    // (a plain Map keeps first-insertion order).
    sessionAttachmentCache.delete(sessionId);
    sessionAttachmentCache.set(sessionId, entry);
    return entry;
  }
  if (entry === undefined) {
    entry = {
      initialized: false,
      refreshing: null,
      scannedSeq: null,
      items: new Map(),
      all: new Map(),
      deliverables: new Map(),
      itemsVersion: 0,
      sortedAt: -1,
      sorted: null,
    };
    sessionAttachmentCache.set(sessionId, entry);
    while (sessionAttachmentCache.size > SESSION_CACHE_LIMIT) {
      const oldest = sessionAttachmentCache.keys().next().value;
      if (oldest === undefined) break;
      sessionAttachmentCache.delete(oldest);
    }
  }
  return entry;
}

function addAttachment(entry, item) {
  if (entry.items.has(item.attachmentId)) return;
  entry.items.set(item.attachmentId, item);
  pruneRetainedMap(entry.items);
  entry.itemsVersion += 1;
}

/**
 * Read image/file content blocks that appeared in assistant or tool messages.
 * User-uploaded prompt attachments are intentionally not listed here; they are
 * inputs, not conversation output.
 */
const EXPLICIT_EXPORT_TOOL = /(^|[_:-])(present|export)([_:-]|$)/i;

function isExplicitExportTool(name) {
  return EXPLICIT_EXPORT_TOOL.test(String(name || ''));
}

function collectMediaBlocks(events, entry) {
  if (!Array.isArray(events)) return;
  // Only user-facing exports count. Intermediate files that merely appear in
  // the transcript (screenshots, reads, temp renders) are deliberately ignored.
  const userAttachmentIds = new Set();
  const toolNameByCallId = new Map();
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue;
    if (event.type === 'user/message') {
      const content = event.data?.message?.content ?? event.data?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block !== null && typeof block === 'object' && block.attachment !== null && typeof block.attachment === 'object'
          && typeof block.attachment.attachmentId === 'string') {
          userAttachmentIds.add(block.attachment.attachmentId);
        }
      }
      continue;
    }
    if (event.type === 'tool/call' && typeof event.data?.callId === 'string' && typeof event.data?.name === 'string') {
      toolNameByCallId.set(event.data.callId, event.data.name);
    }
  }
  for (const event of events) {
    if (event === null || typeof event !== 'object' || event.type !== 'tool/result') continue;
    const message = event.data?.message;
    if (message === null || typeof message !== 'object' || message.role !== 'tool' || !Array.isArray(message.content)) continue;
    const toolName = toolNameByCallId.get(message.toolCallId) ?? '';
    if (!isExplicitExportTool(toolName)) continue;
    const createdAt = Number(event.time) || 0;
    for (const block of message.content) {
      if (block === null || typeof block !== 'object' || block.type !== 'file' || block.attachment === null || typeof block.attachment !== 'object') continue;
      const ref = block.attachment;
      if (typeof ref.attachmentId !== 'string' || ref.attachmentId.length === 0) continue;
      if (userAttachmentIds.has(ref.attachmentId)) continue;
      if (typeof ref.name !== 'string' || ref.name.trim().length === 0) continue;
      const storedName = ref.name.trim();
      const name = displayNameFor(storedName);
      const kind = kindForName(storedName);
      const bytes = Math.max(0, Number(ref.bytes) || 0);
      if ((kind !== 'video' && kind !== 'audio') || bytes <= 0) continue;
      addAttachment(entry, {
        attachmentId: ref.attachmentId,
        kind,
        name,
        bytes,
        width: 0,
        height: 0,
        mediaType: mimeForName(storedName),
        storage: 'file',
        createdAt,
        ref: { attachmentId: ref.attachmentId, name: storedName, bytes },
      });
    }
  }
}

/** Drop one cached attachment identity from every listing it can appear in. */
function removeAttachment(entry, attachmentId) {
  if (!entry.items.has(attachmentId) && !entry.all.has(attachmentId)) return;
  entry.items.delete(attachmentId);
  entry.all.delete(attachmentId);
  entry.itemsVersion += 1;
}

/**
 * Forget one delivered path whose file vanished or stopped being a regular
 * non-empty file: the cached entry and the attachment id it published must not
 * stay listed (or keep serving stale bytes) after that.
 */
function pruneDeliverable(entry, filePath) {
  const previous = entry.deliverables.get(filePath);
  if (previous === undefined) return;
  entry.deliverables.delete(filePath);
  removeAttachment(entry, previous.attachmentId);
}

function collectDeliverables(events, entry) {
  if (!Array.isArray(events)) return;
  for (const event of events) {
    if (event === null || typeof event !== 'object' || event.type !== 'deliverables/presented') continue;
    const files = event.data?.files;
    if (!Array.isArray(files)) continue;
    const createdAt = Number(event.time) || 0;
    for (const file of files) {
      if (file === null || typeof file !== 'object' || typeof file.path !== 'string') continue;
      const filePath = file.path;
      const name = filePath.split(/[\\/]/).pop() || 'delivered-file';
      const kind = kindForName(filePath) ?? 'file';
      let stat;
      try {
        stat = statSync(filePath);
      } catch {
        pruneDeliverable(entry, filePath);
        continue;
      }
      if (!stat.isFile() || stat.size <= 0) {
        pruneDeliverable(entry, filePath);
        continue;
      }
      const attachmentId = `deliverable:${createHash('sha256').update(`${filePath}:${stat.mtimeMs}:${stat.size}`).digest('hex').slice(0, 40)}`;
      const previous = entry.deliverables.get(filePath);
      // A later delivery of the same path may carry new bytes (a re-export);
      // replace the cached record so the advertised size and id stay current.
      if (previous === undefined || previous.attachmentId !== attachmentId) {
        // Retire the superseded identity from both listings before publishing
        // the fresh one, or /session-media lists the same path twice.
        if (previous !== undefined) removeAttachment(entry, previous.attachmentId);
        pruneRetainedMap(entry.deliverables);
        entry.deliverables.set(filePath, {
          attachmentId, kind, name: displayNameFor(name), bytes: stat.size,
          width: 0, height: 0, mediaType: mimeForName(name),
          storage: 'deliverable', path: filePath, createdAt,
          ref: { attachmentId, path: filePath, name, bytes: stat.size },
        });
      }
      if (kind !== 'video' && kind !== 'audio') continue;
      addAttachment(entry, {
        attachmentId,
        kind,
        name: displayNameFor(name),
        bytes: stat.size,
        width: 0,
        height: 0,
        mediaType: mimeForName(name),
        storage: 'deliverable',
        path: filePath,
        createdAt,
        ref: { attachmentId, path: filePath, name, bytes: stat.size },
      });
    }
  }
}

function collectAnyAttachments(events, entry) {
  if (!Array.isArray(events)) return;
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue;
    const message = event.data?.message;
    const content = Array.isArray(message?.content)
      ? message.content
      : Array.isArray(event.data?.content) ? event.data.content : null;
    if (content === null) continue;
    const createdAt = Number(event.time) || 0;
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue;
      if (block.type !== 'image' && block.type !== 'file') continue;
      const ref = block.attachment;
      if (ref === null || typeof ref !== 'object' || typeof ref.attachmentId !== 'string' || ref.attachmentId.length === 0) continue;
      const storedName = storedLeafName(ref);
      const name = storedName.length > 0 ? displayNameFor(storedName) : block.type;
      const bytes = Math.max(0, Number(ref.bytes) || 0);
      const mediaType = typeof block.mediaType === 'string' && block.mediaType.length > 0
        ? block.mediaType
        : typeof ref.mediaType === 'string' && ref.mediaType.length > 0
          ? ref.mediaType
          : mimeForName(storedName.length > 0 ? storedName : name);
      const kind = block.type === 'image' ? 'image' : (kindForName(storedName) ?? 'file');
      const width = Math.max(0, Number(ref.width) || 0);
      const height = Math.max(0, Number(ref.height) || 0);
      if (!entry.all.has(ref.attachmentId)) {
        // The attachment provider verifies an image reference's mediaType,
        // bytes, width, and height before reading it; carry the session's full
        // image reference through instead of a trimmed file-like ref. The file
        // ref must carry the full stored leaf name as well, because the
        // provider rejects any ref name that was shortened for display.
        const storedRef = block.type === 'image'
          ? {
            attachmentId: ref.attachmentId,
            mediaType: typeof ref.mediaType === 'string' && ref.mediaType.length > 0 ? ref.mediaType : mediaType,
            bytes,
            width,
            height,
            ...(storedName.length > 0 ? { name: storedName } : {}),
          }
          : { attachmentId: ref.attachmentId, name: storedName.length > 0 ? storedName : name, bytes };
        pruneRetainedMap(entry.all);
        entry.all.set(ref.attachmentId, {
          attachmentId: ref.attachmentId,
          kind,
          name,
          bytes,
          width,
          height,
          mediaType,
          storage: block.type === 'image' ? 'image' : 'file',
          createdAt,
          ref: storedRef,
        });
      }
    }
  }
}

function lastEventSeq(events) {
  if (!Array.isArray(events) || events.length === 0) return null;
  const seq = events[events.length - 1]?.seq;
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : null;
}

function collectSessionEvents(events, entry) {
  collectMediaBlocks(events, entry);
  collectDeliverables(events, entry);
  collectAnyAttachments(events, entry);
}

async function refreshSessionAttachments(ctx, sessionId) {
  const entry = attachmentCacheFor(sessionId);
  if (entry.refreshing !== null) return entry.refreshing;
  const query = getService(ctx, 'sessionQuery');
  if (query === undefined || query === null) return [];
  const readSession = typeof query.readSession === 'function' ? () => query.readSession(sessionId) : null;
  const readSurface = typeof query.readSurface === 'function' ? () => query.readSurface(sessionId) : null;
  const task = (async () => {
    let loaded = false;
    try {
      if (entry.initialized !== true) {
        if (readSession !== null) {
          const snapshot = await readSession();
          collectSessionEvents(snapshot?.events, entry);
          entry.scannedSeq = lastEventSeq(snapshot?.events);
          entry.initialized = true;
          loaded = true;
        } else if (readSurface !== null) {
          const surface = await readSurface();
          collectSessionEvents(surface?.events, entry);
          entry.scannedSeq = Number.isSafeInteger(surface?.capturedThroughSeq)
            ? surface.capturedThroughSeq
            : lastEventSeq(surface?.events);
          entry.initialized = true;
          loaded = true;
        }
      }
      if (entry.initialized === true && readSurface !== null) {
        const surface = await readSurface();
        collectSessionEvents(surface?.events, entry);
        if (readSession !== null) {
          // readSurface returns model-surface events only: tool/call and
          // deliverables/presented are not surface-eligible, so a surface
          // refresh can never attribute a new export to its tool or learn a
          // new delivered path. Re-read the full log when it advanced past the
          // last complete scan so new exports and deliveries stay visible.
          const capturedSeq = Number.isSafeInteger(surface?.capturedThroughSeq)
            ? surface.capturedThroughSeq
            : null;
          const advanced = capturedSeq === null
            || entry.scannedSeq === null
            || capturedSeq > entry.scannedSeq;
          if (advanced) {
            const snapshot = await readSession();
            collectSessionEvents(snapshot?.events, entry);
            entry.scannedSeq = lastEventSeq(snapshot?.events) ?? capturedSeq;
          }
        }
      }
    } catch {
      // A persisted/partial session may resist the full read; the current
      // surface is still useful and much smaller.
      if (loaded !== true && readSurface !== null) {
        try {
          const surface = await readSurface();
          collectSessionEvents(surface?.events, entry);
          if (entry.scannedSeq === null) {
            entry.scannedSeq = Number.isSafeInteger(surface?.capturedThroughSeq)
              ? surface.capturedThroughSeq
              : lastEventSeq(surface?.events);
          }
          entry.initialized = true;
        } catch {
          // Leave the cache uninitialized so a later request can retry.
        }
      }
    }
    // The full sorted list is returned: /session-media pages it with ?offset=
    // and the attachment/object/deliverable routes must be able to find any
    // cached item, including ones older than the first page.
    if (entry.sortedAt !== entry.itemsVersion || entry.sorted === null) {
      entry.sorted = [...entry.items.values()]
        .sort((a, b) => a.createdAt - b.createdAt || a.attachmentId.localeCompare(b.attachmentId));
      entry.sortedAt = entry.itemsVersion;
    }
    return entry.sorted;
  })();
  entry.refreshing = task;
  try {
    return await task;
  } finally {
    if (entry.refreshing === task) entry.refreshing = null;
  }
}

function sendJson(res, statusCode, payload, method) {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-length', Buffer.byteLength(body));
  res.end(method === 'HEAD' ? undefined : body);
}

function sendNotFound(res, message = 'Attachment not found.', method = 'GET') {
  const body = message;
  res.statusCode = 404;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-length', Buffer.byteLength(body));
  res.end(method === 'HEAD' ? undefined : body);
}

function sendBadRequest(res, message = 'Invalid request.', method = 'GET') {
  const body = message;
  res.statusCode = 400;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-length', Buffer.byteLength(body));
  res.end(method === 'HEAD' ? undefined : body);
}

function publicAttachment(sessionId, item) {
  return {
    attachmentId: item.attachmentId,
    kind: item.kind,
    name: item.name,
    bytes: item.bytes,
    width: item.width,
    height: item.height,
    mediaType: item.mediaType,
    createdAt: item.createdAt,
    url: `${SESSION_ATTACHMENT_PATH}?sessionId=${encodeURIComponent(sessionId)}&attachmentId=${encodeURIComponent(item.attachmentId)}`,
  };
}

function readOnlyMethod(req, res) {
  const method = typeof req.method === 'string' ? req.method.toUpperCase() : '';
  if (method === 'GET' || method === 'HEAD') return method;
  sendMethodNotAllowed(res);
  req.resume();
  return null;
}

/**
 * Read the optional `/session-media` `offset` page cursor. An absent parameter
 * means the first page; anything that is not a plain decimal non-negative safe
 * integer within the documented bound is rejected rather than silently coerced.
 */
function readSessionMediaOffset(url) {
  const raw = url.searchParams.get('offset');
  if (raw === null) return 0;
  if (!/^[0-9]+$/.test(raw)) return null;
  const offset = Number(raw);
  if (!Number.isSafeInteger(offset) || offset > MAX_SESSION_MEDIA_OFFSET) return null;
  return offset;
}

async function handleSessionMediaRequest(ctx, req, res) {
  const method = readOnlyMethod(req, res);
  if (method === null) return;
  let url;
  try {
    url = new URL(req.url ?? '', 'http://localhost');
  } catch {
    sendBadRequest(res, 'Invalid request URL.', method);
    return;
  }
  const sessionId = normalizeSessionId(url.searchParams.get('sessionId'));
  if (sessionId === null) {
    sendBadRequest(res, 'sessionId is required.', method);
    return;
  }
  const offset = readSessionMediaOffset(url);
  if (offset === null) {
    sendBadRequest(res, 'offset must be a non-negative integer no greater than ' + MAX_SESSION_MEDIA_OFFSET + '.', method);
    return;
  }
  const items = await refreshSessionAttachments(ctx, sessionId);
  const pageItems = items.slice(offset, offset + SESSION_ATTACHMENT_LIMIT);
  const nextOffset = offset + pageItems.length < items.length ? offset + pageItems.length : null;
  sendJson(res, 200, {
    ok: true,
    version: 1,
    filtered: true,
    sessionId,
    items: pageItems.map((item) => publicAttachment(sessionId, item)),
    nextOffset,
  }, method);
}

/**
 * Build a header-safe `Content-Disposition` value.
 *
 * HTTP header values must be Latin-1 safe: node:http throws ERR_INVALID_CHAR for
 * any character outside it, which would turn a perfectly valid Chinese-named
 * deliverable into a 404 (and leak the already-opened stream). The plain
 * `filename=` fallback is therefore ASCII-only, while the real name is carried
 * in the RFC 5987 `filename*=` parameter.
 */
function contentDisposition(name) {
  const original = truncateSafeText(String(name || 'media').replace(/[\r\n"]/g, ''), DISPLAY_NAME_LIMIT) || 'media';
  const fallback = original.replace(/[^\x20-\x7e]/g, '_') || 'media';
  const encoded = encodeURIComponent(original).replace(/['()*]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  return `inline; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** Release a stream that will not be consumed (HEAD, or an aborted response). */
async function discardStream(stream) {
  if (stream === null || stream === undefined) return;
  try {
    if (typeof stream.destroy === 'function') stream.destroy();
    else if (typeof stream.return === 'function') await stream.return();
  } catch {
    // The stream is already gone.
  }
}

/** Byte length of a file-backed stream, read from its opened descriptor so a
 * delivered file rewritten after it was listed is advertised at its real size. */
function streamFileBytes(stream, fallbackBytes) {
  if (stream === null || typeof stream !== 'object' || typeof stream.fd !== 'number') return fallbackBytes;
  try {
    const stat = fstatSync(stream.fd);
    return stat.isFile() ? stat.size : fallbackBytes;
  } catch {
    return fallbackBytes;
  }
}

/** Wait for backpressure to clear, or for the response to close or abort. */
function waitForDrain(res) {
  return new Promise((resolve) => {
    const settle = () => {
      res.off('drain', settle);
      res.off('close', settle);
      res.off('error', settle);
      resolve();
    };
    res.on('drain', settle);
    res.on('close', settle);
    res.on('error', settle);
  });
}

/** Stage the media response headers; nothing is committed until the first write. */
function writeMediaHeaders(res, stream, item, contentType) {
  res.statusCode = 200;
  res.setHeader('content-type', contentType || 'application/octet-stream');
  res.setHeader('content-length', String(streamFileBytes(stream, item.bytes)));
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('content-disposition', contentDisposition(item.name));
}

/** True while a normal error status can still be written to this response. */
function canSendStatus(res) {
  return res.headersSent !== true && res.destroyed !== true;
}

/** Remove staged headers after a stream failed before a header was committed. */
function resetResponseHeaders(res) {
  for (const name of res.getHeaderNames()) res.removeHeader(name);
}

/**
 * Stream one provider file into the response.
 *
 * The first chunk is pulled before a header is committed, so a provider that
 * still rejects the reference (for example a stored leaf name the local backend
 * refuses) is answered with a normal 404 instead of a destroyed response, which
 * the browser reports as a socket hang-up. A stream that was opened is always
 * released. Returns false only when no header was committed, so the caller can
 * still answer with a normal error status; true once the response was committed
 * or completed.
 */
async function streamToResponse(res, stream, item, contentType, method) {
  if (method === 'HEAD') {
    try {
      writeMediaHeaders(res, stream, item, contentType);
    } finally {
      await discardStream(stream);
    }
    res.end();
    return true;
  }

  let iterator;
  let current;
  try {
    iterator = stream[Symbol.asyncIterator]();
    current = await iterator.next();
  } catch {
    await discardStream(stream);
    return false;
  }

  try {
    writeMediaHeaders(res, stream, item, contentType);
  } catch {
    await discardStream(stream);
    resetResponseHeaders(res);
    return false;
  }

  let failedBeforeHeaders = false;
  try {
    while (current.done !== true) {
      if (res.destroyed) break;
      if (!res.write(current.value)) {
        await waitForDrain(res);
        if (res.destroyed) break;
      }
      current = await iterator.next();
    }
    if (!res.destroyed) res.end();
  } catch {
    failedBeforeHeaders = !res.headersSent && !res.destroyed;
    if (!failedBeforeHeaders && !res.destroyed) res.destroy();
  } finally {
    await discardStream(stream);
  }
  if (failedBeforeHeaders) {
    resetResponseHeaders(res);
    return false;
  }
  return true;
}

async function handleSessionAttachmentRequest(ctx, req, res) {
  const method = readOnlyMethod(req, res);
  if (method === null) return;
  let url;
  try {
    url = new URL(req.url ?? '', 'http://localhost');
  } catch {
    sendBadRequest(res, 'Invalid request URL.', method);
    return;
  }
  const sessionId = normalizeSessionId(url.searchParams.get('sessionId'));
  const attachmentId = normalizeAttachmentId(url.searchParams.get('attachmentId'));
  if (sessionId === null || attachmentId === null) {
    sendBadRequest(res, 'sessionId and attachmentId are required.', method);
    return;
  }
  const items = await refreshSessionAttachments(ctx, sessionId);
  const item = items.find((candidate) => candidate.attachmentId === attachmentId);
  if (item === undefined) {
    sendNotFound(res, 'Attachment not found.', method);
    return;
  }
  await serveAttachmentItem(ctx, res, item, method);
}

async function serveAttachmentItem(ctx, res, item, method) {
  const attachments = getService(ctx, 'attachments');
  if (attachments === undefined || attachments === null) {
    sendNotFound(res, 'Attachment storage is unavailable.', method);
    return;
  }

  if (item.storage === 'deliverable' && typeof item.path === 'string' && item.path.length > 0) {
    let stream;
    try {
      stream = createReadStream(item.path);
      await once(stream, 'open');
      if (await streamToResponse(res, stream, item, item.mediaType, method)) return;
    } catch {
      await discardStream(stream);
    }
    if (canSendStatus(res)) sendNotFound(res, 'Delivered file is unavailable.', method);
    return;
  }

  if (item.storage === 'image' && item.kind === 'image' && typeof item.mediaType === 'string' && item.mediaType.startsWith('image/')) {
    try {
      const stored = await attachments.readImage(item.ref);
      const data = Buffer.from(stored.data);
      res.statusCode = 200;
      res.setHeader('content-type', stored.ref?.mediaType ?? item.mediaType);
      res.setHeader('content-length', String(data.length));
      res.setHeader('cache-control', 'no-store');
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('content-disposition', contentDisposition(item.name));
      res.end(method === 'HEAD' ? undefined : data);
      return;
    } catch {
      // Fall through to the host-path fallback.
    }
    try {
      if (typeof attachments.imageHostPath === 'function') {
        const hostPath = attachments.imageHostPath(item.ref);
        if (typeof hostPath === 'string' && hostPath.length > 0) {
          const stream = createReadStream(hostPath);
          try {
            await once(stream, 'open');
          } catch (error) {
            await discardStream(stream);
            throw error;
          }
          if (await streamToResponse(res, stream, item, item.mediaType, method)) return;
        }
      }
    } catch {
      // Report the normal 404 below.
    }
    if (canSendStatus(res)) sendNotFound(res, 'Attachment bytes are unavailable.', method);
    return;
  }

  // The provider accepts only a ref whose name equals the full stored leaf
  // name; item.name is display text and may be shortened, so it cannot be used
  // to build the reference.
  const fileRef = { attachmentId: item.attachmentId, name: providerRefName(item), bytes: item.bytes };
  if (typeof attachments.readFileStream === 'function') {
    try {
      const stream = await attachments.readFileStream(fileRef);
      if (await streamToResponse(res, stream, item, item.mediaType, method)) return;
    } catch {
      // Fall back to a host-owned file path when the backend has no byte stream.
    }
  }
  try {
    if (typeof attachments.fileHostPath === 'function') {
      const hostPath = attachments.fileHostPath(fileRef);
      if (typeof hostPath === 'string' && hostPath.length > 0) {
        const stream = createReadStream(hostPath);
        try {
          await once(stream, 'open');
        } catch (error) {
          await discardStream(stream);
          throw error;
        }
        if (await streamToResponse(res, stream, item, item.mediaType, method)) return;
      }
    }
  } catch {
    // Report the normal 404 below.
  }
  if (canSendStatus(res)) sendNotFound(res, 'Attachment bytes are unavailable.', method);
}

async function handleSessionObjectRequest(ctx, req, res) {
  const method = readOnlyMethod(req, res);
  if (method === null) return;
  let url;
  try {
    url = new URL(req.url ?? '', 'http://localhost');
  } catch {
    sendBadRequest(res, 'Invalid request URL.', method);
    return;
  }
  const sessionId = normalizeSessionId(url.searchParams.get('sessionId'));
  const attachmentId = normalizeAttachmentId(url.searchParams.get('attachmentId'));
  if (sessionId === null || attachmentId === null) {
    sendBadRequest(res, 'sessionId and attachmentId are required.', method);
    return;
  }
  const entry = attachmentCacheFor(sessionId);
  await refreshSessionAttachments(ctx, sessionId);
  let item = entry.all.get(attachmentId);
  if (item === undefined) {
    const name = url.searchParams.get('name');
    const requestedName = typeof name === 'string' ? name.trim() : '';
    const bytes = Number(url.searchParams.get('bytes'));
    if (requestedName.length > 0 && requestedName.length <= MAX_STORED_NAME_CHARS) {
      // The query name is the full stored leaf name of a not-yet-cached
      // attachment. Keep it intact in the provider reference and shorten only
      // the display name, because the provider rejects a truncated ref name.
      const fileRef = { attachmentId, name: requestedName, bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : 0 };
      item = {
        attachmentId,
        kind: kindForName(requestedName) ?? 'file',
        name: displayNameFor(requestedName),
        bytes: fileRef.bytes,
        width: 0,
        height: 0,
        mediaType: mimeForName(requestedName),
        storage: 'file',
        createdAt: 0,
        ref: fileRef,
      };
    }
  }
  if (item === undefined) {
    sendNotFound(res, 'Conversation file not found.', method);
    return;
  }
  await serveAttachmentItem(ctx, res, item, method);
}

async function handleSessionDeliverableRequest(ctx, req, res) {
  const method = readOnlyMethod(req, res);
  if (method === null) return;
  let url;
  try {
    url = new URL(req.url ?? '', 'http://localhost');
  } catch {
    sendBadRequest(res, 'Invalid request URL.', method);
    return;
  }
  const sessionId = normalizeSessionId(url.searchParams.get('sessionId'));
  const filePath = url.searchParams.get('path');
  if (sessionId === null || typeof filePath !== 'string' || filePath.length === 0 || filePath.length > 4096) {
    sendBadRequest(res, 'sessionId and path are required.', method);
    return;
  }
  const entry = attachmentCacheFor(sessionId);
  await refreshSessionAttachments(ctx, sessionId);
  const item = entry.deliverables.get(filePath);
  if (item === undefined) {
    sendNotFound(res, 'Delivered file not found.', method);
    return;
  }
  await serveAttachmentItem(ctx, res, item, method);
}

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(EXPORT_VIDEO_TOOL));
  ctx.effect(() => ctx.tools.register(TIMELINE_TOOL));
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: WORKER_PATH,
    handler: handleWorkerRequest,
  }));
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: BRIDGE_PATH,
    handler: (req, res) => handleBridgeRequest(req, res),
  }));
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SESSION_MEDIA_PATH,
    handler: (req, res) => handleSessionMediaRequest(ctx, req, res),
  }));
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SESSION_ATTACHMENT_PATH,
    handler: (req, res) => handleSessionAttachmentRequest(ctx, req, res),
  }));
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SESSION_OBJECT_PATH,
    handler: (req, res) => handleSessionObjectRequest(ctx, req, res),
  }));
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: SESSION_DELIVERABLE_PATH,
    handler: (req, res) => handleSessionDeliverableRequest(ctx, req, res),
  }));
  ctx.effect(() => () => {
    sessionAttachmentCache.clear();
    bridgeSessions.clear();
  });
}

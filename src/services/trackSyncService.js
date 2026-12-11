import {
  isSynced,
  markSynced,
  getStoredTrackId,
  getStoredModifiedTime,
  getStoredVersion,
  getStoredFilename,
  getStoredExt,
  getStoredBaseTitle,
  findStateEntryByBaseTitle,
  findStateEntryByTrackId,
  removeStateEntry,
} from '../utils/syncState.js';
import { getExtension, getDriveStream } from './driveService.js';
import {
  deleteTrack,
  uploadTrack,
  findBestTrackMatch,
  findMatchingTrackIds,
  sendNotification,
} from './soundCloudService.js';
import { updatePlaylistsOnTrackChange } from './playlistService.js';
import { isOlderOrSameVersion } from '../utils/versionUtils.js';

/**
 * Uploadt een nieuwe track, werkt alle playlists bij (bovenaan in CarPlay Mixes, in-place in overige playlists)
 * en verwijdert daarna pas eventuele oude tracks.
 */
async function uploadAndUpdatePlaylists({
  drive,
  accessToken,
  playlistId,
  file,
  trackTitle,
  artistName,
  toDelete,
  log,
}) {
  const driveStream = await getDriveStream(drive, file.id);
  const track = await uploadTrack(accessToken, {
    trackTitle,
    artistName,
    driveStream,
    filename: file.name,
    fileSize: parseInt(file.size, 10),
  });

  await updatePlaylistsOnTrackChange(accessToken, {
    oldTrackIds: Array.from(toDelete),
    newTrackId: track.id,
    carPlayPlaylistId: playlistId,
    log,
  });

  for (const matchId of toDelete) {
    await deleteTrack(accessToken, matchId);
  }

  return track;
}

/**
 * Synchronizes an individual audio file from Google Drive to SoundCloud.
 * Handles existing track updates, replacements (e.g. extension changes), and new uploads.
 *
 * @param {Object} params
 * @param {Object} params.drive - Google Drive client
 * @param {string} params.accessToken - SoundCloud access token
 * @param {string|number} params.playlistId - Target SoundCloud playlist ID
 * @param {Array} params.playlistTracks - Tracks currently in the SoundCloud playlist
 * @param {Object} params.state - In-memory sync state
 * @param {Object} params.info - File info object ({ file, cleanTitle, baseTitle, explicitVersion, version })
 * @param {string} params.artistName - Artist/Folder name
 * @param {Function} params.log - Logger function
 */
export async function syncTrack({
  drive,
  accessToken,
  playlistId,
  playlistTracks,
  state,
  info,
  artistName,
  skippedUncompressedById = new Map(),
  log = console.log,
}) {
  const { file, baseTitle } = info;
  let version = info.version;
  const ext = getExtension(file.name);
  const storedTrackId = getStoredTrackId(state, file.id);

  // Controleer of de track aanwezig is in de SoundCloud playlist (op ID of op matchende titel)
  const trackInPlaylistById = storedTrackId
    ? playlistTracks.some(t => String(t.id) === String(storedTrackId))
    : false;
  const matchingIds = findMatchingTrackIds(playlistTracks, baseTitle);
  const bestMatch = findBestTrackMatch(playlistTracks, baseTitle);
  const existsOnSoundCloud = trackInPlaylistById || matchingIds.length > 0;

  // Zoek een eerdere state entry voor deze baseTitle (op baseTitle of via gematchte SoundCloud track)
  const priorStateMatch = findStateEntryByBaseTitle(state, baseTitle) ||
    (bestMatch ? findStateEntryByTrackId(state, bestMatch.id) : null);
  const [priorDriveId, priorEntry] = priorStateMatch || [null, null];
  const isReplacementFile = Boolean(priorDriveId && priorDriveId !== file.id);

  if (info.explicitVersion !== null) {
    version = info.explicitVersion;
  } else if (bestMatch?.version && bestMatch.version > version) {
    version = bestMatch.version;
  }

  if (isSynced(state, file.id)) {
    const storedVersion = getStoredVersion(state, file.id);
    const storedModified = getStoredModifiedTime(state, file.id);
    const storedExt = getStoredExt(state, file.id);
    const storedFilename = getStoredFilename(state, file.id);
    const storedBaseTitle = getStoredBaseTitle(state, file.id);
    const storedTime = storedModified ? new Date(storedModified).getTime() : 0;
    const fileTime = file.modifiedTime ? new Date(file.modifiedTime).getTime() : 0;

    let needsUpdate = false;
    let updateReason = '';
    let isContentUpdate = false;

    if (!existsOnSoundCloud) {
      needsUpdate = true;
      updateReason = 'track ontbreekt op SoundCloud';
    } else if (storedExt && ext !== storedExt) {
      needsUpdate = true;
      isContentUpdate = true;
      updateReason = `extensie gewijzigd (${storedExt} → ${ext})`;
    } else if (storedFilename && file.name !== storedFilename) {
      needsUpdate = true;
      isContentUpdate = true;
      updateReason = `bestandsnaam gewijzigd (${storedFilename} → ${file.name})`;
    } else if (storedVersion === null) {
      needsUpdate = (storedTime && fileTime > storedTime) || !storedTime;
      if (needsUpdate) {
        isContentUpdate = true;
        updateReason = 'gewijzigde tijd (legacy)';
      }
    } else if (version !== storedVersion) {
      needsUpdate = true;
      updateReason = `versie v${storedVersion} → v${version}`;
    } else if (fileTime > storedTime) {
      needsUpdate = true;
      isContentUpdate = true;
      updateReason = 'bestand aangepast in Drive';
    }

    if (needsUpdate) {
      if (bestMatch && storedVersion !== null && bestMatch.version > storedVersion && String(bestMatch.id) !== String(storedTrackId)) {
        const recoveredTitle = `${baseTitle} (v${bestMatch.version})`;
        log(`  [RECOVERY] Lokale status bijgewerkt naar bestaande SoundCloud versie voor ${recoveredTitle} (ID: ${bestMatch.id}).`);
        await markSynced(state, file.id, bestMatch.id, file.modifiedTime, bestMatch.version, file.name, ext, baseTitle);
        return;
      }

      const prevVersion = Math.max(storedVersion ?? 0, bestMatch?.version ?? 0, 1);
      if (info.explicitVersion !== null) {
        version = info.explicitVersion;
      } else if (isContentUpdate && version <= prevVersion) {
        version = prevVersion + 1;
      } else if (storedVersion !== null && !isContentUpdate && version === storedVersion) {
        version = storedVersion;
      }

      const trackTitle = `${baseTitle} (v${version})`;
      const versionPair = `v${storedVersion} → v${version}`;
      const reasonDetail = (storedVersion !== null && version !== storedVersion && !updateReason.includes(versionPair))
        ? `${updateReason} (${versionPair})`
        : updateReason;

      log(`  [UPDATE] Update gedetecteerd voor ${baseTitle} (${reasonDetail}), nieuwe track wordt geüpload...`);
      const toDelete = new Set([...matchingIds, ...(storedTrackId ? [storedTrackId] : [])]);

      const track = await uploadAndUpdatePlaylists({
        drive,
        accessToken,
        playlistId,
        file,
        trackTitle,
        artistName,
        toDelete,
        log,
      });

      await markSynced(state, file.id, track.id, file.modifiedTime, version, file.name, ext, baseTitle);
      await sendNotification(`🔄 Mix geüpdatet:\n${trackTitle}`);
      log(`  ✓ ${trackTitle} (ID: ${track.id}) [REPLACED]`);
    } else {
      const currentVersion = storedVersion ?? (bestMatch ? bestMatch.version : version);
      const currentTrackId = trackInPlaylistById ? storedTrackId : (bestMatch ? bestMatch.id : storedTrackId);
      if (!storedExt || !storedBaseTitle || !storedFilename || currentTrackId !== storedTrackId || storedVersion === null) {
        await markSynced(state, file.id, currentTrackId, storedModified, currentVersion, file.name, ext, baseTitle);
      }
      log(`  [SKIPPED] ${baseTitle} (v${currentVersion}) - already synced`);
    }
    return;
  }

  // Bestand niet in state onder huidig file.id: controleer of het een vervangend bestand is
  if (isReplacementFile) {
    if (bestMatch && priorEntry?.version && bestMatch.version > priorEntry.version && String(bestMatch.id) !== String(priorEntry.scTrackId)) {
      const recoveredTitle = `${baseTitle} (v${bestMatch.version})`;
      log(`  [RECOVERY] Lokale status bijgewerkt naar bestaande SoundCloud versie voor ${recoveredTitle} (ID: ${bestMatch.id}).`);
      await removeStateEntry(state, priorDriveId);
      await markSynced(state, file.id, bestMatch.id, file.modifiedTime, bestMatch.version, file.name, ext, baseTitle);
      return;
    }

    const oldExt = priorEntry?.ext || 'onbekend';
    const prevVersion = Math.max(priorEntry?.version ?? 0, bestMatch?.version ?? 0, 1);
    const skippedPriorFile = skippedUncompressedById.get(priorDriveId) ?? null;
    if (
      existsOnSoundCloud &&
      skippedPriorFile &&
      isOlderOrSameVersion({
        file,
        explicitVersion: info.explicitVersion,
        priorEntry,
        skippedPriorFile,
        prevVersion,
      })
    ) {
      const priorLabel = priorEntry?.filename || skippedPriorFile.name || oldExt;
      log(`  [SKIPPED] ${baseTitle} (${file.name}) - niet nieuwer dan huidige gesyncte versie (${priorLabel}, v${prevVersion})`);
      return;
    }

    if (info.explicitVersion !== null) {
      version = info.explicitVersion;
    } else if (version <= prevVersion) {
      version = prevVersion + 1;
    }
    const trackTitle = `${baseTitle} (v${version})`;
    log(`  [UPDATE] Vervangend bestand gedetecteerd voor ${baseTitle} (${oldExt} → ${ext}, v${prevVersion} → v${version}), nieuwe track wordt geüpload...`);
    const toDelete = new Set([
      ...matchingIds,
      ...(priorEntry?.scTrackId ? [priorEntry.scTrackId] : []),
      ...(bestMatch?.id ? [bestMatch.id] : []),
    ]);

    const track = await uploadAndUpdatePlaylists({
      drive,
      accessToken,
      playlistId,
      file,
      trackTitle,
      artistName,
      toDelete,
      log,
    });

    await removeStateEntry(state, priorDriveId);
    await markSynced(state, file.id, track.id, file.modifiedTime, version, file.name, ext, baseTitle);
    await sendNotification(`🔄 Mix geüpdatet:\n${trackTitle}`);
    log(`  ✓ ${trackTitle} (ID: ${track.id}) [REPLACED]`);
    return;
  }

  if (bestMatch) {
    log(`  [RECOVERY] SoundCloud track gevonden voor ${baseTitle} met versie v${bestMatch.version}`);
    const trackTitle = `${baseTitle} (v${version})`;

    if (bestMatch.version === version) {
      log(`  [RECOVERY] Lokale status hersteld voor ${trackTitle}. Geen upload nodig.`);
      await markSynced(state, file.id, bestMatch.id, file.modifiedTime, version, file.name, ext, baseTitle);
      return;
    } else if (version < bestMatch.version) {
      log(`  [SKIPPED] ${baseTitle} (${file.name}) - versie v${version} is lager dan bestaande SoundCloud versie v${bestMatch.version}`);
      return;
    } else {
      log(`  [RECOVERY-UPDATE] Versieverschil gedetecteerd voor ${baseTitle} (SoundCloud v${bestMatch.version} → Drive v${version}), nieuwe track wordt geüpload...`);
      const toDelete = new Set([...matchingIds, bestMatch.id]);

      const track = await uploadAndUpdatePlaylists({
        drive,
        accessToken,
        playlistId,
        file,
        trackTitle,
        artistName,
        toDelete,
        log,
      });

      await markSynced(state, file.id, track.id, file.modifiedTime, version, file.name, ext, baseTitle);
      await sendNotification(`🔄 Mix geüpdatet:\n${trackTitle}`);
      log(`  ✓ ${trackTitle} (ID: ${track.id}) [REPLACED]`);
      return;
    }
  }

  // Echt nieuw bestand (of stray opruimen indien aanwezig)
  const trackTitle = `${baseTitle} (v${version})`;
  const toDelete = new Set(matchingIds);

  log(`  ↑ ${trackTitle} …`);

  const track = await uploadAndUpdatePlaylists({
    drive,
    accessToken,
    playlistId,
    file,
    trackTitle,
    artistName,
    toDelete,
    log,
  });

  await markSynced(state, file.id, track.id, file.modifiedTime, version, file.name, ext, baseTitle);
  await sendNotification(`✅ Nieuwe mix:\n${trackTitle}`);
  log(`  ✓ ${trackTitle} (ID: ${track.id})`);
}

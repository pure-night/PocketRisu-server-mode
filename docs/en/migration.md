<p align="center">
  <strong>English</strong> | <a href="../ko/migration.md">한국어</a>
</p>

# Migration Guide

How to move data from RisuAI or PocketRisu to PocketRisu Server Mode.

- **From RisuAI**
  - [1. Import from RisuAI Account](#1-import-from-risuai-account) — Web RisuAI with account sync. The server downloads the account data directly.
  - [2. Local Backup File (.bin)](#2-local-backup-file-bin) — The most common method.
- **From PocketRisu**
  - [3. Use PocketRisu Data As Is](#3-use-pocketrisu-data-as-is) — Current PocketRisu.
  - [4. Save Folder Zip Upload](#4-save-folder-zip-upload) — Old PocketRisu (NodeOnly), small datasets.
  - [5. Save Folder Direct Copy](#5-save-folder-direct-copy) — Old PocketRisu (NodeOnly), large datasets.

> ⚠️ Methods 1, 2, 4 and 5 **replace the current data in server mode with the imported data** (nothing is merged). Back up your existing data first.


---

## From RisuAI

### 1. Import from RisuAI Account

The server downloads the characters, chats, settings and images saved in your web RisuAI (risuai.xyz) account directly from RisuAI.

1. **In web RisuAI** (if you have not been using account sync): log in under Settings > Account & Files and turn on "Save Data in Account". If a choice appears, pick "Save Current Data to Account", then type `RISUAI` in the confirmation box.
2. **In server mode**: Settings > Data Migration > "Import from RisuAI account", accept RisuAI's Terms of Service and log in.
3. Check the number of characters, chats and images and the estimated time, then press "Start import".
4. When it ends, the page reloads by itself.

- One item is downloaded per second, so with many images this can take several hours.
- If the server restarts or the RisuAI login expires, logging in again downloads only what is left.
- Images inserted into chats (inlays) are not imported.

### 2. Local Backup File (.bin)

1. **In existing RisuAI**: Settings > Backup > "Save Local Backup" to export a `.bin` file.
2. **In server mode**: Settings > Data Migration > "Load upstream RisuAI local backup" to import the `.bin` file.

> ⚠️ Backups made in the latest web RisuAI (risuai.xyz) are encrypted and rejected with an "encrypted backup" message ([kwaroran/Risuai#1681](https://github.com/kwaroran/Risuai/issues/1681)). In that case, use [1. Import from RisuAI Account](#1-import-from-risuai-account).


---

## From PocketRisu

### 3. Use PocketRisu Data As Is

The save format is the same, so PocketRisu's `save` folder or Docker volume can be used as is.

- **Portable / Git Clone**: copy the `save` folder from the old install folder into the server mode install folder.
- **Docker**: in the folder with your existing `docker-compose.yml`, replace it with this repository's `docker-compose.yml` and start it. The volume name is the same, so your data carries over.
  ```bash
  docker compose down
  curl -L https://raw.githubusercontent.com/pure-night/PocketRisu-server-mode/server-mode/docker-compose.yml -o docker-compose.yml
  docker compose up -d
  docker tag ghcr.io/pure-night/pocketrisu-server-mode:latest ghcr.io/pocketrisu/pocketrisu:server-mode
  ```

### 4. Save Folder Zip Upload

1. Compress the `save` folder of the old PocketRisu as a zip file.
2. In server mode, open Settings > Data Migration > "Import save folder from NodeRisu".
3. Upload the zip via "Load from Save Folder (Zip Upload)".

> If the file is large, the upload may fail. In that case, use [5. Save Folder Direct Copy](#5-save-folder-direct-copy).

### 5. Save Folder Direct Copy

Suitable for large datasets (several GB or more).

1. Stop the server.
2. Copy the contents of the old PocketRisu `save` folder into server mode's `save` folder.
    - **Portable / Git Clone**: the `save` folder in the install folder
    - **Docker**:
      ```bash
      docker compose stop
      docker cp ./save/. risuai-nodeonly:/app/save/
      docker compose start
      ```
3. Start the server — migration runs automatically. Progress shows in the server log (terminal, or `docker compose logs` for Docker).
4. When it is done, use Settings > Data Migration > "Import save folder from NodeRisu" > "Clean Up Migrated Save Files" to remove the original files and reclaim disk space.


---

## Which Method Should I Choose?

| Situation                                               | Recommended Method            |
| ------------------------------------------------------- | ----------------------------- |
| Migrating from Web RisuAI                               | 2. `.bin` backup              |
| Migrating from Web RisuAI, backup rejected as encrypted | 1. Import from RisuAI Account |
| Migrating from PocketRisu                               | 3. Use data as is             |
| Migrating from old PocketRisu, small data               | 4. Zip upload                 |
| Migrating from old PocketRisu, large data               | 5. Save folder direct copy    |


---

## Import Size Limits

Streamed `.bin` backup imports and save-folder ZIP uploads use separate environment variables (values in bytes, positive safe integers):

| Variable | Default | Applies to |
| --- | --- | --- |
| `RISU_BACKUP_STREAM_MAX_BYTES` | `4294967296` (4 GiB) | Streamed `.bin` backup imports (`/api/backup/import`, `/api/backup/import/prepare`) |
| `RISU_BACKUP_IMPORT_MAX_BYTES` | `536870912` (512 MiB) | Save-folder ZIP uploads and uncompressed expansion (`/api/migrate/save-folder/upload`) |

If you previously raised or lowered `RISU_BACKUP_IMPORT_MAX_BYTES` to control `.bin` backup imports, move that value to `RISU_BACKUP_STREAM_MAX_BYTES` and restart the server. Invalid, zero, negative, or non-integer values fall back to the default limit.


---

← [Back to README](../../README.md)

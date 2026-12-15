package server

import (
	"os"
	"strconv"
)

func (q *request) mirrorBackupsEnabled() bool {
	return q.C.Mode == "production" && q.C.Mirror.Enabled && uuidPattern.MatchString(q.mirror.node.ID)
}

func (q *request) adminBackup() result {
	if len(q.body) != 0 || len(q.query) != 0 {
		return problem(400, "备份使用主站配置，不接受自定义参数")
	}
	if !q.mirrorBackupsEnabled() {
		return problem(409, "主站未启用镜像快照")
	}
	if !q.mirror.startBackup(true) {
		return problem(409, "备份任务正在执行或等待重试，请稍后再试")
	}
	return result{202, M{"accepted": true}}
}

// Check the expected files without scanning directories or hashing large dumps
// on every refresh. Never return filesystem paths, credentials or dump contents.
func snapshotFiles(root *os.Root, id string) (business, internal int64, manifestPresent bool) {
	if root == nil || !uuidPattern.MatchString(id) {
		return
	}
	info, err := root.Lstat(id)
	if err != nil || !info.IsDir() {
		return
	}
	dir, err := root.OpenRoot(id)
	if err != nil {
		return
	}
	defer dir.Close()
	size := func(name string) int64 {
		if st, err := dir.Lstat(name); err == nil && st.Mode().IsRegular() {
			return st.Size()
		}
		return 0
	}
	return size("business.sql.gz"), size("internal.dump"), size("manifest.json") > 0
}

func (q *request) adminBackups() result {
	page := 1
	if q.has("page") {
		page, _ = strconv.Atoi(q.v("page"))
	}
	if !q.fields("page") || len(q.query["page"]) > 1 || page < 1 || page > 10000 {
		return problem(400, "备份列表参数无效")
	}
	m := q.mirror
	m.mu.Lock()
	job, busy := m.backupJob, m.backingUp.Load()
	m.mu.Unlock()
	enabled := q.mirrorBackupsEnabled()
	out := M{"enabled": enabled, "s3Enabled": q.C.DumpDatabase.Enabled && q.C.DumpDatabase.S3Upload.Enabled,
		"job": job, "busy": busy, "current": nil, "available": false, "items": []M{}, "page": page, "hasMore": false}
	if !enabled {
		return ok(out)
	}
	root, err := os.OpenRoot(q.C.Mirror.BackupDirectory)
	if err == nil {
		defer root.Close()
	}
	inspect := func(row M) {
		id := str(row, "id")
		business, internal, manifestPresent := snapshotFiles(root, id)
		row["businessBytes"], row["internalBytes"] = business, internal
		row["complete"] = business > 0 && internal > 0 && manifestPresent
		switch row["s3"] {
		case "uploaded", "failed", "disabled":
		default:
			row["s3"] = "unknown"
		}
		if job.State == "uploading" && job.SnapshotID == id {
			row["s3"] = "uploading"
		}
	}
	// Use the same protocol, schema and epoch checks as the mirror download API.
	snap, valid := q.currentSnapshot()
	if snap.ID != "" {
		record := q.one(`SELECT value->>'s3' AS s3 FROM private.mirror_state WHERE key=$1 AND value->>'owner'=$2`, managedPrefix+snap.ID, m.node.ID)
		current := M{"id": snap.ID, "created": snap.CreatedAt, "cursor": snap.Cursor, "s3": record["s3"]}
		inspect(current)
		out["current"] = current
		out["available"] = valid && current["businessBytes"] == snap.Bytes
	}
	const limit = 5
	items := q.all(`SELECT value->>'id' AS id, value->>'created' AS created, value->>'cursor' AS cursor, value->>'s3' AS s3
		FROM private.mirror_state WHERE key LIKE 'go.snapshot.%' AND value->>'owner'=$1
		AND key='go.snapshot.' || (value->>'id') AND key<>$2
		ORDER BY value->>'created' DESC, key DESC LIMIT $3 OFFSET $4`, m.node.ID, managedPrefix+snap.ID, limit+1, (page-1)*limit)
	if len(items) > limit {
		out["hasMore"] = true
		items = items[:limit]
	}
	for _, row := range items {
		inspect(row)
	}
	out["items"] = items
	return ok(out)
}

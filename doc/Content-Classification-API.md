# 内容标记 API

所有接口都使用 JSON。API v1 只支持视频 `targetType=video` 和 UP 主 `targetType=uploader`。视频标识使用 BVID，UP 主标识使用无前导零的十进制 UID。分类 key 列表见 `GET /api/contentLabels/categories`。

内容标记与现有播放片段 API 分离；本 API 不改变 `/api/skipSegments` 和 `/api/videoLabels`。

## 分类目录

`GET /api/contentLabels/categories`

返回分类和当前服务开关：

```json
{
  "apiVersion": 1,
  "enabled": true,
  "categories": [
    {
      "id": "aislop",
      "name": "AI 泔水",
      "description": "低质量的 AI 生成视频。",
      "scopes": ["video", "uploader"]
    }
  ]
}
```

## 提交标记与证据

`POST /api/contentLabels`

请求至少包含 `video` 或 `uploader`。一个请求可同时包含两者：

```json
{
  "userID": "0123456789abcdef0123456789abcdef01234567",
  "video": {
    "videoID": "BV1xxxxxxxxx",
    "categories": ["aivoice", "clickbait"]
  },
  "uploader": {
    "uid": "123456",
    "categories": ["aislop"],
    "evidenceVideoIDs": ["BV1xxxxxxxxx", "BV2yyyyyyyy"]
  }
}
```

- `userID` 使用客户端现有匿名用户 ID，且须达到服务端 `minUserIDLength`。服务端只保存其哈希值；该 ID 由客户端提供，不等同登录认证或“一人一票”的强身份保证。
- `video.videoID` 必须是 Bilibili 视频详情接口可验证的 BVID。`video.categories` 至少包含一个不同的有效分类。
- `uploader.uid` 是目标 UP 主 UID。`uploader.categories` 至少包含一个有效分类。
- UP 主标签必须提供 `evidenceVideoIDs`，或同时提交 `video`，由服务端将 `video.videoID` 加为证据。每个证据 BVID 都会校验 `owner.mid` 与目标 UID 一致。
- 每次最多提供 `contentLabels.maxEvidenceVideosPerSubmission` 个证据视频；视频分类和 UP 主分类都允许多选。
- 投稿会为每个标签记录提交者的一张赞成票。已有用户投过该标签时保留其现有选择，不会覆盖反对票。

成功响应包含本次涉及的标签，包括仍待审核的状态：

```json
{
  "apiVersion": 1,
  "labels": [
    {
      "targetType": "uploader",
      "targetID": "123456",
      "category": "aislop",
      "positiveVotes": 1,
      "negativeVotes": 0,
      "score": 1,
      "state": "pending",
      "source": "community",
      "sourceRef": null,
      "createdAt": 1790000000000,
      "updatedAt": 1790000000000,
      "evidenceVideoIDs": ["BV1xxxxxxxxx", "BV2yyyyyyyy"],
      "evidenceCount": 2
    }
  ]
}
```

## 赞成、反对和撤回

`POST /api/contentLabels/vote`

```json
{
  "targetType": "uploader",
  "targetID": "123456",
  "category": "aislop",
  "userID": "0123456789abcdef0123456789abcdef01234567",
  "vote": -1
}
```

`vote` 只能是 `1`（赞成）、`-1`（反对）或 `0`（撤回自己的票）。票按哈希后的客户端 userID 去重；重复投票会更新该用户原来的选择。成功响应返回更新后的标签状态。目标标签不存在时返回 `404`。

## 按目标查标签

`GET /api/contentLabels?targetType=uploader&ids=123456,789012`

`targetType` 为 `video` 或 `uploader`。`ids` 是逗号分隔的 ID，最多 100 个。只返回状态为 `active` 的标签；无标签的目标不出现在 `labels` 数组中。票数、来源、更新时间、证据总数和按 BVID 排序的前 20 个证据随标签返回。该接口可用来批量查询当前页面视频或作者。

## 分页拉取分类名单

`GET /api/contentLabels/list?targetType=uploader&category=aislop&limit=100`

按 `targetID` 升序分页返回某对象类型和分类下的公开 `active` 标签。第一页固定数据快照上界，分页期间新建或更新的记录在下一次完整同步中获取：

```json
{
  "apiVersion": 1,
  "targetType": "uploader",
  "category": "aislop",
  "snapshot": 1790000000000,
  "labels": [],
  "nextCursor": null
}
```

默认每页 100 条，`limit` 最大 250。若 `nextCursor` 非空，原样传入 `cursor` 获取下一页；游标绑定对象类型、分类和快照，参数不匹配或格式无效时返回 `400`。客户端应在整轮同步成功后替换本地该分类快照，避免分页中断导致名单被截断。重新开始完整同步时省略游标。响应提供 ETag，列表可安全缓存并重新验证。

## 状态码与限流

- `400`：字段、ID、分类、投票值、游标或证据格式无效。
- `404`：投票目標不存在。
- `422`：服务端无法验证视频或 UID 与证据视频投稿者不一致。
- `429`：提交或投票超过服务端 IP 限流。
- `503`：功能被关闭，或实例处于只读模式。
- `500`：内部存储或处理错误。

分类目录始终可读，以便客户端发现功能开关。功能关闭时，内容标记查询返回 `503`，分类目录仍返回 `enabled: false`；只读模式下查询可用，提交和投票返回 `503`。

# 分类配置

内置分类统一定义在 `src/config/categoryDefinitions.ts`。服务启动时合并 `config.json5` 的覆盖项，得到 `config.categories`。查询、提交校验、分类投票、锁定、用户权限、统计和 SponsorBlock 转载请求都使用这份配置。

默认包含 `jumpscare` 和四个 AIGC 整片分类（`aigc_voiceover`、`aigc_script`、`aigc_video`、`aigc_overall`）。AIGC 分类只支持已有的 `full` 动作，其他分类继续按各自定义提供动作。分类存储格式和接口参数不变，不需要数据库迁移。

## 覆盖默认分类

`config.json5` 不需要复制整份分类名单，只写需要修改的字段：

```json
{
    "categories": {
        "jumpscare": { "enabled": false },
        "sponsor": { "actions": ["skip", "mute"] }
    }
}
```

对象字段按分类合并，`actions` 数组整体替换。上述配置禁用惊吓分类，并关闭广告分类的 `full` 动作；其他分类保留默认设置。修改后重启应用生效。

片段选择和标签的 Redis 缓存键、HTTP ETag 包含分类配置摘要，重启后会区分新旧配置。原始片段缓存仍可复用；已有 CDN 和客户端缓存按原有有效期更新。

禁用分类会拒绝新的提交、分类投票和锁定，默认播放查询也不再返回该分类。已有记录保留，用户分类统计继续计数。需要保留历史统计的分类应设置 `enabled: false`，保留其定义。

## 增加分类

内置分类只需要在 `CATEGORY_DEFINITIONS` 增加一项，其他地方不再维护分类名单。内置分类类型自动从定义表的键推导。

也可以在 `config.json5` 中增加部署专用分类：

```json
{
    "categories": {
        "custom_warning": { "actions": ["mute"] }
    }
}
```

新分类默认启用，只从本站取片段。它会自动出现在默认查询、分类统计和校验中。客户端仍需提供该分类的文案、颜色和设置入口；服务端配置不会自动更新插件。

支持以下字段：

- `actions`：允许的动作，取值为 `skip`、`mute`、`full`、`poi`。新分类必须提供；空数组表示不允许任何动作。
- `enabled`：是否启用，默认 `true`。
- `sponsorBlock`：是否从 SponsorBlock 转载，默认 `false`。只有确认上游支持同名分类时才启用。请求只包含启用的上游分类，返回记录也按各分类的动作配置过滤。
- `minimumSkipDuration`：普通用户提交 `skip` 动作时的最短秒数，默认 `0`。保留 VIP 豁免。
- `excludeFromCoverage`：新提交区间是否排除在已有的覆盖率检查之外，默认 `false`。`padding` 的默认值为 `true`。
- `fullVideoPriority`：多个整片标签的选择优先级，数值越小越优先。锁定标签仍然优先。未指定时排在有明确优先级的分类之后。

启动时检查分类名称、动作和字段类型，错误配置会阻止启动。名称使用小写字母、下划线或连字符，并以字母开头。自定义分类经过同样的运行时校验，类型使用字符串品牌表示。

## 兼容旧配置

旧的 `categoryList`、`categorySupport` 仍可读取，按以下顺序解析：

1. 加载内置定义。
2. 应用旧的 `categorySupport` 动作覆盖，以及 `categoryList` 启用白名单。显式空白名单会禁用所有分类。
3. 应用 `categories` 中明确提供的字段。

旧白名单之外的分类仍然禁用。新增分类时，如果部署还保留旧白名单，需要在 `categories` 中显式设置 `enabled: true`，或先将旧白名单迁移为各分类的 `enabled` 设置。

未知的旧白名单分类必须在 `categorySupport` 或 `categories` 中有动作定义。旧 `categorySupport` 中单独增加的分类不会绕过启用白名单。

解析完成后会生成 `categoryList`、`categorySupport` 兼容快照，供仍读取旧字段的外部代码使用。服务端业务代码统一读取 `config.categories`，修改兼容快照不会改变运行时分类设置。

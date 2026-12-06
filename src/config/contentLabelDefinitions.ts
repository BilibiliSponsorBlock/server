export interface ContentLabelDefinition {
    name: string;
    description: string;
    scopes: readonly ("video" | "uploader")[];
}

/**
 * Content labels describe a video or an uploader. They are intentionally
 * separate from SponsorBlock categories, which control playback actions.
 */
export const CONTENT_LABEL_DEFINITIONS = {
    aislop: {
        name: "AI 泔水",
        description: "低质量的 AI 生成视频。",
        scopes: ["video", "uploader"],
    },
    aivoice: {
        name: "AI 配音",
        description: "主要使用 AI 合成语音配音。",
        scopes: ["video", "uploader"],
    },
    clickbait: {
        name: "标题党",
        description: "用夸张标题或封面误导观众点击。",
        scopes: ["video", "uploader"],
    },
    copycat: {
        name: "搬运与切片",
        description: "未经授权搬运或切片他人内容。",
        scopes: ["video", "uploader"],
    },
    fakenews: {
        name: "假新闻/阴谋论",
        description: "传播缺乏依据的假新闻或阴谋论。",
        scopes: ["video", "uploader"],
    },
    finance: {
        name: "投资理财",
        description: "无从业资质而提供不负责任的理财投资教学、晒投资收益或宣传投资项目。",
        scopes: ["video", "uploader"],
    },
    sales: {
        name: "推销带货",
        description: "直播带货、软广恰饭，或引流推销商品、课程。",
        scopes: ["video", "uploader"],
    },
    spam: {
        name: "垃圾内容",
        description: "重复、低价值或以骚扰为目的的内容。",
        scopes: ["video", "uploader"],
    },
    superstition: {
        name: "封建迷信、伪科学与宗教",
        description: "包括算命占卜、鬼神玄学和无执业医师资格的医疗建议；不包括历史科普。",
        scopes: ["video", "uploader"],
    },
    troll: {
        name: "对立引战",
        description: "以制造群体对立或争吵为主要目的的内容。",
        scopes: ["video", "uploader"],
    },
} as const satisfies Record<string, ContentLabelDefinition>;

export type ContentLabelCategory = keyof typeof CONTENT_LABEL_DEFINITIONS;
export type ContentLabelTargetType = "video" | "uploader";

export function isContentLabelCategory(value: string): value is ContentLabelCategory {
    return Object.prototype.hasOwnProperty.call(CONTENT_LABEL_DEFINITIONS, value);
}

export function supportsContentLabelTarget(category: string, targetType: ContentLabelTargetType): boolean {
    return isContentLabelCategory(category)
        && (CONTENT_LABEL_DEFINITIONS[category].scopes as readonly string[]).includes(targetType);
}

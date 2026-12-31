//! The product library is a subset of intranet Confluence content. The policy applies
//! to imported files too, even after unbinding or syncing to another computer.
use regex::Regex;
use std::sync::LazyLock;

pub fn limited(url: &str) -> bool {
    // Base the policy on the parsed origin, including for old synced shards.
    // Private Confluence servers on their standard port default to product docs.
    reqwest::Url::parse(url).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.port() == Some(8090)
            && url.host_str().and_then(|h| h.parse::<std::net::Ipv4Addr>().ok()).is_some_and(|ip| ip.is_private())
    })
}

static PUBLIC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)faq|q&a|(?:^|[^a-z])qa(?:[^a-z]|$)|常见(问题|故障)|疑难(问题|解答)|问题(解答|排查|处理|汇总|及解决|与解决)|故障(排查|处理)|使用答疑|产品(介绍|概述|概览|简介|说明|文档|资料|功能|手册|白皮书|特性|指南|培训教材|使用|知识)|功能(介绍|概述|说明|清单|列表|操作)|交付功能单|系统(介绍|简介|概述|说明|功能)|(?:使用|用户|操作|快速入门)(?:手册|教程|指南|说明|指引|文档|方法|步骤|入门)|快速入门|用户帮助|帮助文档|操作流程|(?:系统|产品|功能|平台|模块|软件|应用).{0,8}(?:简介|介绍)|user(?:guide|manual)|product(?:overview|introduction|guide)|troubleshooting"
).unwrap()
});
static REPORT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)(?:日|周|月|季|年|季度|年度)报|工作(?:汇报|报告|日报|周报|记录|周记|日志|小结|总结|安排|计划|进展)|每日(?:工作|汇总)|今日工作|明日(?:工作|计划|安排)|本周(?:工作|总结)|下周(?:计划|工作)|考勤|人事通知|值班|绩效考核|员工名单|复盘|请假|薪酬|会议记录|内部通知|项目例会|项目(?:进度|进展|汇报)|会议纪要|例会纪要|(?:daily|weekly|monthly|quarterly|annual)[\s_-]*(?:report|worklog|summary)"
).unwrap()
});
static INTERNAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)会议|周会|例会|纪要|绩效|考勤|考核|薪酬|人事|招聘|财务|报销|请假|通讯录|排班|工时|值班|总结|复盘|汇报|进度|计划|周记|日记|周志|工作记录|客户清单|项目管理|部门管理|内部通知|内部管理|部门通知|公司制度|管理制度|管理办法|需求评审|需求池|需求清单|测试报告|缺陷清单|会议记录|meetingminutes|timesheet|[.](?:eml|msg|pst|ost|exe|msi|dmg|apk|dll|bat|cmd|sh|sql|ps1|reg|ini|conf|env|key|pem|pfx|zip|rar|7z|tgz|tar|gz)$"
).unwrap()
});

fn compact(value: &str) -> String {
    value.chars().filter(|c| !c.is_whitespace() && !matches!(c, '-' | '_' | '·' | '\u{200b}')).collect()
}

pub fn forbidden(value: &str) -> bool {
    let key = compact(value);
    INTERNAL.is_match(&key) || REPORT.is_match(&key)
}
pub fn category(value: &str) -> bool {
    !forbidden(value) && PUBLIC.is_match(&compact(value))
}
pub fn report(body: &str) -> bool {
    REPORT.is_match(body) || REPORT.is_match(&compact(body))
}

// An inherited section is marked only after the authenticated metadata pass
// checked its ancestors. Legacy attachments store their page on line two.
pub const INHERITED: &str = ":product1";
pub const WITHDRAWN: &str = ":withdrawn";
pub fn visible(kind: &str, title: &str, version: &str, body: &str, part: u32) -> bool {
    if version == WITHDRAWN || !matches!(kind, "page" | "attachment") || forbidden(title) {
        return false;
    }
    let owner = if kind == "attachment" && part == 0 { body.lines().nth(1).unwrap_or_default() } else { "" };
    !forbidden(owner)
        && (category(title) || category(owner) || version.ends_with(INHERITED)
            // Only part 0 contains the parent. The index and uploader require
            // the whole revision (including that approved part) before use.
            || (kind == "attachment" && part > 0))
        && !report(body)
}

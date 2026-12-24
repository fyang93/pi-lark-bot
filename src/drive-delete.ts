import { WorkspaceError } from "./oauth.ts";

export const deleteScopes = ["space:document:delete", "drive:drive.metadata:readonly"];

interface FileTarget { token: string; type: string }
const types = new Set(["docx", "doc", "sheet", "bitable", "file", "mindnote", "slides", "folder"]);

/** Never append --yes to model argv. Reconstruct a single, unambiguous operation. */
export function deletionTarget(args: string[]): FileTarget {
  const invalid = new WorkspaceError("高风险操作仅支持单个目标：drive +delete --file-token ID --type 类型。不能删除快捷方式或传入多个目标。");
  const flags = new Map<string, string>();
  for (let i = 2; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--yes" || arg === "--yes=true" || arg === "--json") continue;
    const match = /^--(file-token|type|format)(?:=(.*))?$/.exec(arg);
    if (!match || flags.has(match[1])) throw invalid;
    const value = match[2] ?? args[++i];
    if (!value || value.startsWith("-")) throw invalid;
    flags.set(match[1], value);
  }
  const token = flags.get("file-token"), type = flags.get("type");
  if (!token || !/^[a-zA-Z0-9_-]{1,256}$/.test(token) || !type || !types.has(type) ||
      !["json", "pretty"].includes(flags.get("format") ?? "json")) throw invalid;
  return { token, type };
}

type Run = (args: string[]) => Promise<string>;

export async function fileTitle(run: Run, target: FileTarget): Promise<string> {
  const data = { request_docs: [{ doc_token: target.token, doc_type: target.type }] };
  const result = JSON.parse(await run(["drive", "metas", "batch_query", "--data", JSON.stringify(data)]));
  const files = result?.data?.metas;
  const file = Array.isArray(files) && files.length === 1 ? files[0] : undefined;
  if (result?.ok !== true || file?.doc_token !== target.token || file?.doc_type !== target.type ||
      typeof file.title !== "string" || !file.title.trim())
    throw new WorkspaceError("无法核实文件名称、类型或 ID，未删除。请检查访问权限和目标文件。");
  return file.title;
}

export async function deleteConfirmed(run: Run, target: FileTarget, title: string) {
  if (await fileTitle(run, target) !== title)
    throw new WorkspaceError("文件名称已变化，未删除。请重新核对。");
  const text = await run(["drive", "+delete", "--file-token", target.token, "--type", target.type, "--yes"]);
  const result = JSON.parse(text);
  if (result?.ok !== true || result.data?.file_token !== target.token || result.data.type !== target.type)
    throw new WorkspaceError("无法核实删除结果，请检查文件状态，勿自动重试。");
  return { text, status: result.data.deleted === true ? "已删除。" : "删除请求已提交，尚未确认完成。请勿重复提交。" };
}

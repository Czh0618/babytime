import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function action(identifier: string, parameters: Record<string, unknown>) {
  return { WFWorkflowActionIdentifier: `is.workflow.actions.${identifier}`, WFWorkflowActionParameters: parameters };
}

const output = (OutputUUID: string, OutputName: string) => ({ Type: "ActionOutput", OutputUUID, OutputName });
const input = (uuid: string, name: string) => ({ WFSerializationType: "WFTextTokenAttachment", Value: output(uuid, name) });
const variable = (reference: Record<string, string>) => ({
  WFSerializationType: "WFTextTokenString",
  Value: { string: "\uFFFC", attachmentsByRange: { "{0, 1}": reference } },
});

function dictionary(values: Record<string, readonly [string, string]>) {
  return {
    WFSerializationType: "WFDictionaryFieldValue",
    Value: {
      WFDictionaryFieldValueItems: Object.entries(values).map(([name, [uuid, outputName]]) => ({
        WFItemType: 0,
        WFKey: { WFSerializationType: "WFTextTokenString", Value: { string: name } },
        WFValue: variable(output(uuid, outputName)),
      })),
    },
  };
}

export function buildShortcut() {
  const config = "DE8F84CB-7787-46F8-A325-7F108B567901";
  const settings = "D606B293-F80B-43D9-BAA3-9541316C23BF";
  const url = "9029F108-BCF1-46CD-A4D7-68EB72E0733E";
  const auth = "9C785216-7319-407A-BA2C-35623AD78824";
  const timestamp = "CC8E167A-B3AA-4CA2-B4BF-C88A185B320A";
  const signal = "321A47E2-7267-4A07-BFF5-42EED980C677";
  const setting = (key: string, uuid: string) => action("getvalueforkey", {
    WFInput: input(settings, "settings"), WFDictionaryKey: key, WFGetDictionaryValueType: "Value",
    UUID: uuid, CustomOutputName: key,
  });
  return {
    WFWorkflowName: "BabyTime",
    WFWorkflowIcon: { WFWorkflowIconStartColor: 4282601983, WFWorkflowIconGlyphNumber: 59669 },
    WFWorkflowMinimumClientVersion: 900,
    WFWorkflowMinimumClientVersionString: "900",
    WFWorkflowClientVersion: "2600.0",
    WFWorkflowHasShortcutInputVariables: true,
    WFWorkflowInputContentItemClasses: ["WFStringContentItem"],
    WFWorkflowTypes: [],
    WFWorkflowImportQuestions: [{
      ActionIndex: 0, Category: "Parameter", ParameterKey: "WFTextActionText",
      Text: "粘贴 BabyTime 为这台设备复制的安装配置。请勿分享配置后的快捷指令。", DefaultValue: "",
    }],
    WFWorkflowActions: [
      action("gettext", { WFTextActionText: "", UUID: config, CustomOutputName: "config" }),
      action("detect.dictionary", { WFInput: input(config, "config"), UUID: settings, CustomOutputName: "settings" }),
      setting("url", url),
      setting("authorization", auth),
      action("format.date", {
        WFDate: variable({ Type: "CurrentDate" }), WFDateFormatStyle: "Custom",
        WFDateFormat: "yyyy-MM-dd'T'HH:mm:ss.SSSXXX", WFTimeFormatStyle: "None", UUID: timestamp, CustomOutputName: "timestamp",
      }),
      action("text.match", {
        text: variable({ Type: "ExtensionInput" }), WFMatchTextPattern: "^(?:cry|test-[0-9a-fA-F-]{36})$",
        WFMatchTextCaseSensitive: true, UUID: signal, CustomOutputName: "signal",
      }),
      action("downloadurl", {
        WFURL: variable(output(url, "url")), WFHTTPMethod: "POST", WFHTTPBodyType: "JSON",
        ShowHeaders: true,
        WFHTTPHeaders: dictionary({ Authorization: [auth, "authorization"] }),
        WFJSONValues: dictionary({ signal: [signal, "signal"], occurredAt: [timestamp, "timestamp"] }),
      }),
    ],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dir = mkdtempSync(join(tmpdir(), "babytime-shortcut-"));
  try {
    const source = JSON.stringify(buildShortcut());
    const unsigned = join(dir, "BabyTime.shortcut");
    const signed = join(dir, "signed.shortcut");
    execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", unsigned, "--", "-"], { input: source });
    execFileSync("/usr/bin/shortcuts", ["sign", "--mode", "anyone", "--input", unsigned, "--output", signed], { stdio: "inherit" });
    const data = readFileSync(signed);
    if (data.subarray(0, 4).toString() !== "AEA1") throw new Error("快捷指令签名格式无效。");
    const hash = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");
    writeFileSync(fileURLToPath(new URL("../public/BabyTime.shortcut", import.meta.url)), data);
    writeFileSync(new URL("./iphone-shortcut.sha256.json", import.meta.url),
      JSON.stringify({ source: hash(source), signed: hash(data) }, null, 2) + "\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

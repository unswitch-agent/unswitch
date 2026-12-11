import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const languages = [
  { language: "actions", os: "ubuntu-latest", "build-mode": "none" },
  { language: "javascript-typescript", os: "ubuntu-latest", "build-mode": "none" },
  { language: "c-cpp", os: "ubuntu-latest", "build-mode": "none" },
  { language: "csharp", os: "windows-latest", "build-mode": "manual" },
  { language: "python", os: "ubuntu-latest", "build-mode": "none" },
  { language: "swift", os: "macos-latest", "build-mode": "manual" },
];

// Only narrow the matrix for recognized PR inputs. Build scripts, dependency
// manifests, workflow/config changes and unknown file types get full coverage.
export function selectLanguages(files) {
  if (!files?.length) return languages;
  const selected = new Set(["actions", "javascript-typescript"]);
  for (const file of files) {
    if (/^(?:\.github\/|scripts\/ci-codeql\.mjs$)/.test(file)) return languages;
    if (/\.(?:swift|swiftinterface)$/i.test(file) && !/(^|\/)Package\.swift$/i.test(file)) selected.add("swift");
    else if (/\.(?:cs|csx)$/i.test(file)) selected.add("csharp");
    else if (/\.(?:py|pyi|pyw)$/i.test(file) && !/(^|\/)setup\.py$/i.test(file)) selected.add("python");
    else if (/\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|inl|ipp)$/i.test(file)) selected.add("c-cpp");
    else if (!/\.(?:md|css|svg|png|jpe?g|webp|html)$/i.test(file) &&
             !/^(?:src|server|shared|plugins|tests|cli)\/.+\.[cm]?[jt]sx?$/i.test(file)) return languages;
  }
  return languages.filter(entry => selected.has(entry.language));
}

export function changedFiles(base, head, git = execFileSync) {
  if (![base, head].every(sha => /^[0-9a-f]{40}$/.test(sha))) return null;
  try {
    // NUL delimiters handle newlines. No rename detection so both paths count.
    const paths = git("git", ["diff", "--no-renames", "--name-only", "-z", base + "..." + head, "--"],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    return paths.endsWith("\0") ? paths.slice(0, -1).split("\0") : null;
  } catch (error) {
    console.warn("Could not determine changed files. Running all languages.", error.message);
    return null;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = process.env.GITHUB_EVENT_NAME === "pull_request"
    ? changedFiles(process.env.BASE_SHA, process.env.HEAD_SHA) : null;
  const include = selectLanguages(files);
  console.log("Selected CodeQL languages", include.map(entry => entry.language));
  appendFileSync(process.env.GITHUB_OUTPUT, "matrix=" + JSON.stringify({ include }) + "\n");
}

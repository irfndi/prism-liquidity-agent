import { Command } from "commander";

/**
 * Shell completions without a completion dependency: `prism completion
 * <shell>` prints a tiny stable shim that delegates candidate lookup to
 * the hidden `prism __complete` passthrough, which walks the live
 * commander tree. Scripts never drift from the actual command surface.
 */

function optionFlags(command: Command): string[] {
  const flags: string[] = [];
  for (const option of command.options) {
    if (option.long) flags.push(option.long);
    if (option.short) flags.push(option.short);
  }
  return flags;
}

/**
 * Candidates for the given words after `prism` (last word = partial input,
 * possibly empty). Walks subcommands by name/alias, skipping flags;
 * returns subcommand names/aliases plus the resolved command's flags
 * that start with the partial.
 */
export function completeCandidates(root: Command, args: ReadonlyArray<string>): string[] {
  const partial = args.at(-1) ?? "";
  const words = args.slice(0, -1);
  let node: Command = root;
  for (const word of words) {
    if (word.startsWith("-")) continue;
    const next = node.commands.find(
      (candidate) => candidate.name() === word || candidate.aliases().includes(word),
    );
    if (!next) break;
    node = next;
  }
  const subcommands = node.commands
    .filter((candidate) => candidate.name() !== "__complete")
    .flatMap((candidate) => [candidate.name(), ...candidate.aliases()]);
  return [...subcommands, ...optionFlags(node), "--help"].filter((candidate) =>
    candidate.startsWith(partial),
  );
}

const BASH_SCRIPT = `_prism() {
  local cur
  cur="\${COMP_WORDS[COMP_CWORD]}"
  local candidates
  candidates=$(prism __complete "\${COMP_WORDS[@]:1:COMP_CWORD}")
  # shellcheck disable=SC2206
  COMPREPLY=( $(compgen -W "$candidates" -- "$cur") )
}
complete -F _prism prism
`;

const ZSH_SCRIPT = `#compdef prism
_prism() {
  local -a candidates
  candidates=($\{(f)"$(prism __complete "\${words[@]:1}")"})
  compadd -- $candidates
}
compdef _prism prism
`;

const FISH_SCRIPT = `complete -c prism -f -a '(prism __complete (commandline -cop) (commandline -ct))'
`;

export function completionScript(shell: string): string {
  switch (shell) {
    case "bash":
      return BASH_SCRIPT;
    case "zsh":
      return ZSH_SCRIPT;
    case "fish":
      return FISH_SCRIPT;
    default:
      throw new Error(`Unsupported shell: ${shell} (expected bash, zsh, or fish)`);
  }
}

export function registerCompletionCommand(program: Command): void {
  program.addCommand(
    new Command("__complete")
      .description("Shell completion candidate passthrough (used by prism completion)")
      .argument("[words...]", "Words typed so far; last is the partial word")
      .action((words: string[]) => {
        for (const candidate of completeCandidates(program, words)) {
          console.log(candidate);
        }
      }),
    { hidden: true },
  );
  program.addCommand(
    new Command("completion")
      .description("Print a shell completion script (bash, zsh, fish)")
      .argument("<shell>", "Shell: bash, zsh, or fish")
      .addHelpText(
        "after",
        `\nExamples:
  $ prism completion bash > ~/.prism-completion.bash && echo 'source ~/.prism-completion.bash' >> ~/.bashrc
  $ prism completion zsh > "${"$"}{fpath[1]}/_prism"
  $ prism completion fish > ~/.config/fish/completions/prism.fish`,
      )
      .action((shell: string) => {
        try {
          process.stdout.write(completionScript(shell));
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }
      }),
  );
}

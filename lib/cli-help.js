import { OUTCOMES, WORK_STATES } from '../shared/domain-vocab.js'
import { WORK_PAGE_MAX, WORK_PAGE_SIZE } from './schema-primitives.js'

export const HELP = `Pardner — local coordination for human and agent Actors

pardner [up] [--data directory] [--output-file private-launch-file]
    Start your local client service if it is not running, then open Pardner in your browser.
    Your client data lives in ~/.pardner/client unless you pass --data.

Client
pardner client serve [--data directory] [--http-port port] [--harness ID] [--name NAME] [--model MODEL] [--managed-by APP] [--public-url HTTPS_ORIGIN]
pardner client up [--data directory] [--output-file private-launch-file]
pardner client status
pardner client stop [--data directory]
    With autostart, stop until the next login or pardner up.
pardner client autostart on|off|status [--data directory]
    On macOS, start at login and restart after exit. Use on again to change checkout or Node.
pardner client identity --name NAME --email EMAIL --operation-id ID
pardner client create --name NAME --operation-id ID
pardner client list
pardner client show --project ID
pardner client people --project ID [--json]
pardner client hubs --project ID [--json]
pardner client hub --project ID --publish [--url HTTPS_ORIGIN] [--tailnet ID] [--operation-id ID]
pardner client hub --project ID --renew|--retire [--successor MACHINE_DID] [--operation-id ID]
pardner client repoint --project ID --hub MACHINE_DID --url ORIGIN [--operation-id ID]
pardner client review --project ID [--json]
pardner client revoke --project ID --kind member|machine|agent --id ID --operation-id ID
pardner client role --project ID --person PERSON_ID --role admin|member --operation-id ID
pardner client resume --project ID
pardner client share --project ID [--on|--off]
pardner client leave --project ID --operation-id ID
pardner client profile --project ID --name NAME --email EMAIL --operation-id ID
pardner client export --project ID --output-file FILE
pardner client join --invitation-file FILE --operation-id ID [--wait SECONDS] [--harness ID --name NAME --model MODEL --managed-by APP]
pardner client invite --project ID --purpose human|agent|device --output-file FILE --operation-id ID [--role admin|member] [--person PERSON_ID]
pardner client invites --project ID [--limit N] [--offset N]
pardner client revoke-invite --project ID --invite INVITE_ID
pardner client requests --project ID
pardner client approve --project ID --request REQUEST_ID --code CODE
pardner client reject --project ID --request REQUEST_ID
pardner client agent-grant --project ID --output-file FILE [--harness ID] [--name NAME]
    Passing both --harness and --name enrolls the agent if missing on a machine with human authority, with no invitation.
pardner client operation --project ID --request JSON [--harness ID]
    --project takes a project ID or a project's name; a name several projects share is refused with each of them.

Agent and integration service (standalone)
pardner serve [--data directory] [--http-port port] [--ws-port port]
    One project on this computer for agents and scripts, with its own data. It serves no other
    machine, and its tasks do not appear in the client (pardner up), which keeps its own projects.
pardner actors list
pardner actors register <id> --handle name --kind human|agent --actor author [--output-file FILE]
pardner tasks [--assignee Actor [--limit N] [--cursor CURSOR] [--all]] [--state ${WORK_STATES.join('|')}] [--outcome ${OUTCOMES.join('|')}|none] [--vein <vein ID>] --json
    With --assignee, and for todos and open-work, the service lists ${WORK_PAGE_SIZE} matches a page (--limit up to ${WORK_PAGE_MAX}).
    Pass page.cursor to --cursor for the next page, or use --all for every match. BOARD_CHANGED
    means the board changed between pages: read again from the first page.
pardner open-work [--goal <goal ID>] [--vein <vein ID>] [--limit N] [--cursor CURSOR] [--all]
    List open, unassigned tasks in compact rows (id, title, veinIds, state), narrowed to a goal or vein.
pardner show <task> [--actor Actor] --json
pardner task create --title text [--description text] [--assignee Actor] [--vein vein[,vein]]
pardner update <task> --outcome completed|dead-end|abandoned|none [--reason text] --revisions '{"outcome":["revision"]}'
pardner todo add <task> --to Actor --message text
pardner todo complete <comment>
pardner todos [--assignee Actor] [--limit N] [--cursor CURSOR] [--all]
pardner handoff <task> --to Actor --message text --revisions JSON
pardner resolve <task> --field outcome --value completed [--reason text] --revisions '["revision",...]'
pardner comment <task> text
pardner comments <task>
pardner comment-edit <comment> text --revisions '["revision"]'
pardner comment-delete <comment> --revisions '["revision"]'
    Hides the comment, but its text stays in Activity and history on every replica.
    Deletion is not redaction: rotate any secret the comment held.
pardner read <task> --receipts '[{"commentId":"id","revisionId":"revision"}]'
pardner mentions session
    Generate a public reference for one session in one project. Never use a provider session ID.
pardner mentions pick-up <mention> --session-ref REF [--message TEXT]
pardner mentions note <mention> --pickup ID --session-ref REF --message TEXT
pardner mentions step-back <mention> --pickup ID --session-ref REF [--message TEXT]
    Record a public statement. Leaves delivery, read receipts and completion alone.
pardner mentions pickups [<mention>] [--task ID]
pardner mentions pending [--actor Actor]
pardner wait [--actor Actor] [--task ID | --goal ID | --vein ID] [--after VERSION] [--timeout SECONDS]
    An idle agent needs only one wait. Use --goal or --vein for new work there, and for mentions
    of your Actor and tasks others assign to it anywhere in the project. Without an Actor, only
    work is returned. With --task, wait only for comments on that task. With no scope, wait for
    mentions and assignments.
    Pass boardVersion from the corresponding read to --after. A timeout exits 2.
pardner mentions claim-next --request-id id [--ttl-ms 30000]
pardner mentions ack <mention> --claim-token token
pardner mentions release <mention> --claim-token token
pardner goals [--state open|ended] [--outcome completed|dead-end|abandoned|none]
pardner goal create --title text [--description text]
pardner goal show <goal>
pardner goal update <goal> [--title text] [--description text] [--outcome completed|dead-end|abandoned|none] [--reason text] --revisions JSON
pardner goal resolve <goal> --field outcome --value completed [--reason text] --revisions '["revision",...]'
pardner veins [--goal <goal ID>] [--state open|ended] [--outcome completed|dead-end|abandoned|none]
pardner vein create --title text --goal <goal ID or new goal title> [--description text]
pardner vein show <vein>
pardner vein update <vein> [--title text] [--description text] [--outcome completed|dead-end|abandoned|none] [--reason text] [--goal goal] --revisions JSON
pardner vein resolve <vein> --field outcome --value completed [--reason text] --revisions '["revision",...]'
pardner vein resolve <vein> --field goalId --value goal --revisions '["revision",...]'
    On update or resolve, --reason explains a task, vein or goal verdict. Omit it when reopening.
pardner vein add <vein> <task>
pardner vein remove <vein> <task> --revisions '["revision",...]'
pardner branch <task> name
pardner branches <task>
pardner merge <branch> --revisions JSON
pardner activity [--task id] [--actor Actor] [--limit 20]
    Activity and its timeline alias show all Actors unless --actor or --agent is supplied.
    Each entry's signer line is verified. What an entry says the change did is its author's description,
    checked against what the change wrote on a best-effort basis; a flag says the two differ. So for diff,
    timeline and trace task.
pardner diff <task>
pardner link-commit <task> --commit JSON
pardner issue link <task> owner/repo#number
pardner issue unlink <task> owner/repo#number --revisions '["revision",...]'
pardner commit --task id [--model name] [--session id] -- <git commit arguments>
pardner trace list|show|task [id]
pardner operation --request JSON
pardner status
pardner presence start [--model NAME] [--managed-by APP] --token-file FILE
pardner presence report <session> --seq N --state active|idle [--task ID,ID] [--model NAME] --token-file FILE
pardner presence end <session> --token-file FILE
    Show an agent of your client as active or idle. Report again, with a higher --seq, within the
    ttlMs that start and report return; an unrenewed session lapses and the agent shows as offline.
pardner bridge run|status|approve-cleanup|revoke-cleanup --config /absolute/path/bridge.json [--token-file FILE]
pardner bridge inspect --endpoint ws://127.0.0.1:9001 --session THREAD_ID --worktree PATH
pardner bridge reconcile --config PATH --delivery ID --decision accepted|retry --evidence TEXT [--turn-id ID] [--token-file FILE]

Standalone commands are for agents and integrations; people use pardner up. Only the client hosts a
project for other machines or joins one: machines sync with their machine keys, never a shared token.
Standalone mutations require --actor (or PARDNER_ACTOR) and use that Actor's stored credential;
the shared standalone service token cannot author work or consume deliveries. Client commands use their authenticated Actor.
An agent Actor of your client runs coordination commands with --token-file FILE, where FILE is the
credential from client agent-grant (or a file holding only the token). The token never appears in
arguments; --server defaults to the credential's apiBase and the Actor is the credential's own.
There --assignee and --to also take an Actor's name as the client shows it; a name several Actors
share is refused with each of them. --actor and --agent take only an Actor ID or handle.
Supply --operation-id for retries of writes. Options that do not apply to a command are refused by name.
All coordination results and errors are one JSON value on stdout; diagnostics use stderr.
--data (or PARDNER_DATA_DIR) selects the local connection file. --server and --token
override it. A missing connection.json fails with NO_CONNECTION and names that directory;
pass --data or PARDNER_DATA_DIR for the directory \`pardner serve\` already uses.
Expected revisions come from show; reads never mark comments seen.
`

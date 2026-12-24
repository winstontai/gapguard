/**
 * For the person running Gap Guard, on the machine it runs on:
 *
 *   npm run admin -- help          (in the container: node dist/admin.js help)
 */
import { appUrl, config, signInRequired } from "./config.js";
import { backUp, restore } from "./backup.js";
import { getDb } from "./portfolio/db.js";
import { OWNER_ID } from "./users/context.js";
import { resealSecrets } from "./users/secrets.js";
import { hasTwoFactor, stopTwoFactor } from "./users/totp.js";
import { checkedEmail, dropCodes, findUserByEmail, issueCode, listUsers, setDisabled, setEmail, unlinkTelegram, type User } from "./users/users.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const HELP = `Usage:
  owner <email>          Give the owner's account, with the data saved so far, an email and a link to set its password
  invite                 Make a link that lets one person create an account (7 days)
  users                  List the accounts
  reset-link <email>     Make a link to set a new password (1 day)
  reset-2fa <email>      Turn off two-factor sign-in for someone who lost their phone and recovery codes
  disable <email>        Sign someone out and stop everything that runs for them. Their data stays.
  enable <email>         Undo that
  backup                 Copy the database now
  restore <file>         Replace the database with a backup. Stop Gap Guard first.
  rotate-key             Encrypt stored secrets again after changing ENCRYPTION_KEY. Stop Gap Guard first.`;

function userWith(email: string | undefined): User {
  const user = findUserByEmail(checkedEmail(email));
  if (!user) throw new Error(`No account has the email ${email}.`);
  return user;
}

/** The code goes after the #, which browsers don't send, so it stays out of server logs. */
const link = (kind: "invite" | "reset", code: string) => `${appUrl}/login#${kind}=${code}`;

function resetLink(userId: number): string {
  dropCodes("reset", userId);
  return link("reset", issueCode("reset", userId, DAY_MS));
}

// Backups and a first database are private to the account running this.
process.umask(0o077);

async function run(command: string | undefined, argument: string | undefined): Promise<string> {
  // Opens the file itself, so it must come before anything that opens the database.
  if (command === "restore") {
    if (!argument) throw new Error("Which file? Usage: restore <file>");
    const replaced = restore(argument);
    return `Restored ${argument}.${replaced ? ` The database it replaced is at ${replaced}.` : ""} Start Gap Guard again.`;
  }
  if (["owner", "reset-link"].includes(command ?? "") && !signInRequired) {
    throw new Error("This copy has one user, who doesn't sign in. Set REQUIRE_SIGN_IN=true to ask for a password, or HOSTED=true for several people.");
  }
  if (command === "invite" && !config.HOSTED) throw new Error("This copy is for one person. Set HOSTED=true for several people.");
  getDb();

  switch (command) {
    case "owner":
      setEmail(OWNER_ID, checkedEmail(argument));
      return `Open this link within a day to set the password:\n${resetLink(OWNER_ID)}`;
    case "invite":
      return `One person can create an account with this link in the next 7 days:\n${link("invite", issueCode("invite", null, 7 * DAY_MS))}`;
    case "users":
      return listUsers()
        .map((u) => `${u.id}\t${u.email ?? "(no email)"}\t${u.id === OWNER_ID ? "owner\t" : ""}${hasTwoFactor(u.id) ? "two-factor\t" : ""}${u.disabledTs ? "disabled" : ""}`.trimEnd())
        .join("\n");
    case "reset-link":
      return `Send this link to them. It works once, for a day:\n${resetLink(userWith(argument).id)}`;
    case "reset-2fa": {
      const user = userWith(argument);
      stopTwoFactor(user.id);
      dropCodes("telegram", user.id);
      unlinkTelegram(user.id);
      return "Two-factor sign-in is off for that account, and its Telegram chat is unlinked.";
    }
    case "disable":
    case "enable": {
      const user = userWith(argument);
      if (user.id === OWNER_ID && command === "disable") throw new Error("The owner's account can't be disabled.");
      setDisabled(user.id, command === "disable");
      return `${user.email} is ${command}d.`;
    }
    case "backup":
      return `Saved ${await backUp()}`;
    case "rotate-key":
      return `Encrypted ${resealSecrets()} secrets with the current key. ENCRYPTION_KEY_OLD can be removed now.`;
    default:
      return HELP;
  }
}

run(process.argv[2], process.argv[3]).then(
  (message) => console.log(message),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
);

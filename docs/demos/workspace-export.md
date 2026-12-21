# Demo: taking a workspace out, and bringing it back

An owner exports the whole workspace as ordinary files, reads them without us, and imports them into a new workspace. You play **Olive**, an owner, and **Ada**, a member, in two browser profiles.

## Set up

1. As in the [M2 demo](m2-sync.md#set-up): Postgres, the migrations, PowerSync, the three services, and an owner's invite for Olive. Invite Ada as *member*.
2. Fill the workspace: as Olive, add the project tracker template, comment on a sentence, and drop an image on a page. Make a page in **Private** as Olive, and another as Ada.

## Script

1. **Export it.** As Olive, choose **Export** in the sidebar and **Export workspace**. Close the tab while it works and open **Export** again: it carried on, and is ready to download for a day.
2. **Read it without us.** Unzip it. Each page is a Markdown file, the folders are the sidebar, and each database is a folder with a CSV that opens in any spreadsheet, formula results included. `workspace.yaml` says what was left out. Olive's Private page is there. Ada's isn't, and `grep -r` for its title finds nothing.
3. **Bring it back.** Make a second workspace (`pnpm --filter @workspace/server admin invite w_second Second --role owner`), sign in, and **Import** the ZIP. The preview knows it for an export of ours. Start it: pages, the image, the database with its relations, formulas and views, and the comments, each starting with its author's name.
4. **What a member gets.** As Ada, choose **Export**: the button is **Export my Private pages**, and the ZIP holds only hers.
5. **It goes when the role goes.** With an export of Olive's ready, make her a member from another owner's account. The download answers "export not found", and within a minute the file is gone from the server's `exports` folder.

## What it doesn't show

- **Which tests show each item:** [the acceptance list](../design/workspace-export-acceptance.md).
- **What an export may hold:** the [security page](../security.md).

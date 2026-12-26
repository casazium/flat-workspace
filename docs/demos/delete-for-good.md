# Demo: deleting for good

About three minutes, with an owner and a member in two browsers. The browser test `apps/web/e2e/delete-for-good.spec.ts` does the same.

1. As the owner, make a page **Home** and a page **Plan** with a few words. Move **Plan** to the trash.
2. As the member, open **Trash**. Plan is there with **Restore**, and no **Delete for good**.
3. As the owner, open **Trash** and choose **Delete for good** beside Plan. It counts what's inside, and Cancel has the keyboard.
4. Before pressing, restore Plan as the member. Now press **Delete for good**: nothing is deleted, and it says why.
5. Move Plan to the trash again and delete it. Its line goes, and it goes from the member's trash too.
6. Put two more pages in the trash and choose **Empty trash…**. It says how many were put there in the last 7 days. Type **empty** and press **Empty trash**.
7. As the member, make a Private page, move it to the trash and open **Trash**. It's listed apart, and they can delete it.
8. Go offline. Every button that deletes is off, and it says why.

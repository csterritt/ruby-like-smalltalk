I would like the pager to work in the following way.

Right now, it's a line of inverse-video circles either one line above the bottom, one line below the top, or both.

I would instead like it to work in the following way. For a short file, that can be shown entirely in the current window, there should be no pager control at all.

For a file large enough to need paging, the new pager control line should work in the following way.

It should have an inverse video up-and-down arrow icon at the left and right ends, and hairlines at its top and bottom so it's clearly visually separate from the file contents. It should start positioned in the line above the end of the file, but the user can drag it up and down by the inverse video up-and-down arrow up and down, so that more or less of the parts of the file will be hidden or shown.

There should be a type-in field labeled `Search` at the left, with `arrow-pointing-down` and `arrow-pointing-up` icon buttons next to it. Typing in something, and pressing the down arrow button should search forward in the file from the beginning, and scroll the text above the pager bar to the first instance of that search term, and show the found text in inverse video. The up arrow button should search backward in the file from the end, and scroll the text below the pager bar to the first instance of that search term, and show the found text in inverse video. Clicking either button should take you to the next/previous instance of the search term. If the search term is not found, the pager bar should remain in its current position, and report nothing found.

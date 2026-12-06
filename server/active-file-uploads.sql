SELECT item FROM web_uploads WHERE phase!='committed' AND expires>=unixepoch()

const irc = require("irc-framework");

const autojoinChannels = ["#buddy"];

const bot = new irc.Client({
  host: "irc.edgy1.net",
  port: 6697,
  ssl: true,
  nick: "ansteeBot",
});

bot.on("registered", () => {
  console.log("Connected successfully!");
  autojoinChannels.forEach((chan) => bot.join(chan));
});

bot.on("message", (event) => {
  console.log(`<${event.nick}> ${event.message}`);

  if (event.message === "!ping") {
    bot.say(event.target, `Pong, ${event.nick}!`);
  }
});

bot.connect();

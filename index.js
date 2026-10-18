const autojoinChannels = ["#anstee"];

const irc = require("irc-framework");

const bot = new irc.Client({
  host: "irc.libera.chat",
  port: 6697,
  ssl: true,
  nick: "ansteeb",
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

const irc = require("irc-framework");

const prefix = "+";

const authorisedUsers = ["anstee"];

const autojoinChannels = ["#buddy"];

const commands = {
  ping: {
    response: (bot, event) => {
      bot.say(event.target, `Pong, ${event.nick}!`);
    },
    isRestricted: false,
  },
  pong: {
    response: (bot, event) => {
      bot.say(event.target, `Ping, ${event.nick}!`);
    },
    isRestricted: false,
  },
  pang: {
    response: (bot, event) => {
      bot.say(event.target, `${event.nick}, how dare you!`);
    },
    isRestricted: true,
  },
};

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
  console.log(`${event.target}|<${event.nick}> ${event.message}`);

  if (!event.message.startsWith(prefix)) return;

  const command = event.message.slice(1).trim().toLowerCase();

  const cmd = commands[command];
  if (cmd) {
    if (cmd.isRestricted && !authorisedUsers.includes(event.nick)) {
      bot.say(
        event.target,
        `Sorry ${event.nick}, you don't have permission to use ${prefix}${command}.`,
      );
      return;
    }

    cmd.response(bot, event);
  } else {
    bot.say(event.target, `Unknown command: ${prefix}${command}`);
  }
});

bot.connect();

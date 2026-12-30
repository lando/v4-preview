(({ args }) => {
    const suffix = args.value.trim().toLowerCase().split(" ").filter(Boolean).join("-");
    return "fixture-" + suffix;
})

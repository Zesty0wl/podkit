# Transcribe on your own Mac

`transcriber.py` asks PodKit for episodes to transcribe, does the work on this Mac and sends the transcripts back. Nothing connects in to your Mac.

You need:

- A Mac with Apple silicon and about 32 GB of free memory for the default model.
- [oMLX](https://omlx.ai) running, with `NVIDIA-Nemotron-3.5-Transcribe-30B-A4B-NVFP4` downloaded in it. Any oMLX speech model that returns `diarized_json` should work, but this is the one we've tested.
- The Xcode command line tools (`xcode-select --install`), to find music. This is optional: without them, long music is transcribed too, and can turn into invented words.

## Set it up

1. In PodKit, go to **AI & transcription** and turn on **Use your own computer**.
2. Create an API token under **MCP server**. It must belong to an admin or editor and not be read-only.
3. Save your PodKit address in `~/.config/podkit-transcriber/config.json`:

   ```json
   { "url": "https://podcast.example.com" }
   ```

   Use the address of the console, which may not be the address of the show's website.
4. Save the token in your keychain. Replace the address with your own; you're asked for the token:

   ```sh
   security add-generic-password -U -s podkit-transcriber -a podcast.example.com -w
   ```
5. Add voices, so that people are named. Make a folder for each person in `~/.config/podkit-transcriber/voices`, named as you want them to appear, and put 10 or more clips of only that person in it, 4 to 10 seconds each and from different episodes:

   ```
   voices/Ann/clip1.mp3
   voices/Bo/clip1.mp3
   ```
6. Check it, using oMLX's own Python, which has everything it needs:

   ```sh
   ./run.sh --check
   ```

The first run downloads a small voice-recognition model (about 80 MB).

## Run it

`./run.sh` does everything that is waiting, then stops. To run it every 10 minutes while you're logged in:

```sh
./run.sh --install     # and --uninstall to stop
```

Its log is `~/Library/Logs/podkit-transcriber.log`. To transcribe a file without PodKit, use `./run.sh --file episode.mp3`.

## Guests

Start the transcription from the episode's page and enter everyone who speaks, guest included. One guest without voice clips is recognised as the voice that isn't a host. With several guests, they come out as "Guest 1", "Guest 2" and so on, and you can rename them on the episode's page. Clips from interviews and films are labelled "Other voice".

## When a transcript is held back

A transcript with a gap, repeated lines, an unlikely number of words or mostly unnamed voices isn't sent. The episode's page says why. The file is kept in `~/.config/podkit-transcriber/transcripts`, so you can check it and upload it yourself.

## Other settings

These go in `config.json`: `model`, `server` (default `http://localhost:8000`), `language` (default `en`), `voices` (a folder) and `name` (how this Mac appears in PodKit).

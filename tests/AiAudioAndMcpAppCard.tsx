import { mount, View } from "nsh";
import { Window } from "nsh/desktop";
import { AiAudioArtifactCard } from "../src/components/AiAudioArtifactCard";
import { AiFileArtifactCard } from "../src/components/AiFileArtifactCard";

mount(() => (
  <Window id="test-mcp-media" title="MCP Media Cards Test">
    <View class="w-[460px] p-4 gap-3 bg-background">
      <AiAudioArtifactCard
        audio={() => ({
          id: "aud-test-1",
          title: "Renoise · 2 个音频版本",
          provider: "Renoise",
          model: "show_result",
          tracks: [
            {
              id: "t1",
              title: "夜航 版本 A",
              audioUrl: "file:///tmp/a.mp3",
              localPath: "/tmp/a.mp3",
              durationSec: 120,
              ext: "mp3",
              lyrics: "穿过晚风去往海边",
            },
            {
              id: "t2",
              title: "夜航 版本 B",
              audioUrl: "file:///tmp/b.mp3",
              localPath: "/tmp/b.mp3",
              durationSec: 135,
              ext: "mp3",
            },
          ],
        })}
      />
      <AiFileArtifactCard
        file={() => ({
          id: "file-test-1",
          name: "project-report.pdf",
          fileUrl: "file:///tmp/project-report.pdf",
          localPath: "/tmp/project-report.pdf",
          ext: "PDF",
          sizeBytes: 1_572_864,
          provider: "Drive",
        })}
      />
    </View>
  </Window>
));

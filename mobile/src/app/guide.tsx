import React, { useEffect, useState } from 'react';
import { View } from 'react-native';
import {
  Host,
  FieldGroup,
  Button,
  Text,
  Collapsible,
  Column,
} from '@expo/ui';
import { Stack } from 'expo-router';
import { colors } from '../theme/colors';
import { speechService } from '../services/speech';
import { hapticService } from '../services/haptics';

const GUIDE_SECTIONS = [
  {
    title: 'Instant scene description',
    body: 'Point your camera at anything. Tap Describe Scene or double-tap the viewfinder. IRIS analyzes the scene and speaks what is in front of you.',
  },
  {
    title: 'Ask questions with your voice',
    body: 'Tap Ask Voice and speak naturally. Try “Where is the door?”, “What color is this shirt?”, or “Is there a step ahead?”',
  },
  {
    title: 'Assistive sensing modes',
    body: 'Use the segmented control to switch modes. Explore describes layout, Read Text speaks signs and documents, Hazards watches for obstacles, and Colors identifies clothing and objects.',
  },
  {
    title: 'Live: walk and talk',
    body: 'Tap Live, hold the phone at chest height facing forward and tilted slightly down, then just talk. You can interrupt at any time. IRIS stays quiet unless you speak, something important comes up, or there is danger ahead. Tap Listening to mute your microphone; warnings stay on.',
  },
  {
    title: 'Ask to be guided',
    body: 'In Live, say “Take me to the exit” or “Find a chair”. IRIS tells you which way to turn as it sees the way. At stairs it tells you where the handrail is, and at obstacles which side to pass. It guides by what the camera sees, not by a map, and it never tells you when to cross a road.',
  },
  {
    title: 'What the vibrations mean',
    body: 'One long, strong vibration means danger ahead, followed by a word or two such as “Stairs down”. Two slow, separate buzzes mean guidance has stopped working, so do not rely on it until you hear “Guidance back”.',
  },
  {
    title: 'Stay safe',
    body: 'IRIS supports your cane or guide dog and does not replace them. It needs an internet connection, can be a second or two late, and can miss things. Silence does not mean the way is clear.',
  },
  {
    title: 'Shortcuts',
    body: 'Double-tap the camera to describe instantly. Use the flashlight in the top bar for dark scenes. Listen Again repeats the last description.',
  },
];

export default function GuideScreen() {
  const [openIndex, setOpenIndex] = useState(0);

  const fullNarration =
    'Welcome to the IRIS AI user guide. Point your camera at anything and tap Describe Scene to hear your surroundings. You can also tap Ask Voice to ask any question. Use the control at the top to switch between Explore, Read Text, Hazards, and Colors. Tap Live to talk with IRIS hands-free while you walk, and be warned about danger ahead. One long vibration means danger. Two slow buzzes mean guidance has stopped. IRIS supports your cane or guide dog and does not replace them. Silence does not mean the way is clear.';

  useEffect(() => {
    speechService.announce('How to use IRIS AI guide. Tap Read Guide Out Loud to listen.');
  }, []);

  return (
    <View style={{ flex: 1, backgroundColor: colors.groupedBackground }}>
      <Stack.Toolbar placement="right">
        <Stack.Toolbar.Button
          icon="speaker.wave.2.fill"
          onPress={() => {
            hapticService.tap();
            speechService.speak(fullNarration);
          }}
        />
      </Stack.Toolbar>
      <Host style={{ flex: 1 }}>
        <FieldGroup>
          <FieldGroup.Section title="Audio">
            <Column>
              <Text textStyle={{ fontSize: 15, color: '#8E8E93' }}>
                Listen to a spoken walkthrough of every step.
              </Text>
              <Button
                label="Read Guide Out Loud"
                variant="filled"
                onPress={() => {
                  hapticService.tap();
                  speechService.speak(fullNarration);
                }}
              />
            </Column>
          </FieldGroup.Section>

          <FieldGroup.Section title="Steps">
            {GUIDE_SECTIONS.map((section, index) => (
              <Collapsible
                key={section.title}
                label={`${index + 1}. ${section.title}`}
                isOpen={openIndex === index}
                onOpenChange={(open) => setOpenIndex(open ? index : -1)}
              >
                <Text textStyle={{ fontSize: 16, lineHeight: 22 }}>{section.body}</Text>
              </Collapsible>
            ))}
          </FieldGroup.Section>
        </FieldGroup>
      </Host>
    </View>
  );
}

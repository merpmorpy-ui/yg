import { Slot } from 'expo-router';

// Plain layout: removes the starter's Home/Explore tabs so only the PUV app shows.
export default function RootLayout() {
  return <Slot />;
}

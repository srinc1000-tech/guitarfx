// Plays a plucked-string signal through every amp channel of the real engine and checks sound comes out.
#include "../../android/app/src/main/cpp/engine.hpp"
#include <cstdio>
int main(int c,char**v){ const int fs=48000,N=fs*4/192*192; std::vector<float> in(N),o(N);
 for(int i=0;i<N;i++){double t=i/(double)fs,q=std::fmod(t,.5);int k=(int)(t*2)%4;double f=(double[]){82.4,110,196,330}[k],s=0;for(int h=1;h<6;h++)s+=std::sin(6.2831853*f*h*q)/h*std::exp(-q*(2+h));in[i]=(float)(.12*s*std::min(1.,q*500));}
 int bad=0; for(double g:{.5,.1}) for(int m=0;m<c;m++) for(int light=0;light<(m?2:1);light++){ auto*e=new gfx::Engine(fs);auto P=[&](const char*k,double x){e->setParam(gfx::paramIndex(k),x);};
  P("reverbOn",0);P("ampModel",m?3:1);P("ampGain",g); if(m)e->setNeural(gfx::loadNeuralAmp(v[m],fs,light));
  auto t=std::chrono::steady_clock::now(); for(int i=0;i<N;i+=192)e->process(in.data()+i,o.data()+i,192); double el=std::chrono::duration<double>(std::chrono::steady_clock::now()-t).count(),r=0;int nan=0;for(float x:o){if(x!=x)nan++;else r+=x*x;} r=std::sqrt(r/N);
  printf("%-40s light %d gain %.1f rms %.4f nan %d norm %.3g nam %.1f%% engine %.1f%%\n",m?v[m]:"built-in amp",light,g,r,nan,e->neural()?e->neural()->gain:0,e->neural()?e->neural()->load*100:0,el/4*100); if(r<.003||nan)bad=1; delete e;}
 return bad;}
